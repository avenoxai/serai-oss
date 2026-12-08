import { UnknownWorkspaceError } from "@serai/core";
import { authenticateMcpRequest } from "../auth.js";
import {
  type HubDataset,
  listOwnerElevationGrants,
  resolveOwnerElevation,
  resolveOwnerElevationAuthorizer as resolveCoreOwnerElevationAuthorizer,
} from "@serai/core";
import { z } from "zod";
import {
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
} from "../server-context.js";

const ownerElevationTierSchema = z.enum(["build", "admin", "root"]);

type OwnerElevationAuthorizerField = "grantedBy" | "revokedBy";

type OwnerElevationAuthorizerInput = {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
  grantedBy?: string;
  revokedBy?: string;
};

/**
 * Who authorizes an owner-elevation grant or revocation on the MCP surface. A typed
 * `grantedBy` / `revokedBy` is never proof: with a verified hub token the token subject must be
 * the workspace owner; without one the ACTING actor's workspace member must be (core's
 * `resolveOwnerElevationAuthorizer`). The governed tool then derives the same value again at
 * execution from the acting actor, so the stored grantor cannot be chosen by the caller.
 */
export function resolveOwnerElevationAuthorizer(
  input: OwnerElevationAuthorizerInput,
  authorizerField: OwnerElevationAuthorizerField,
  dataset: HubDataset
): { workspaceId: string; actorId?: string; ownerId: string } {
  const auth = authenticateMcpRequest(input, dataset.actors);
  const workspace = dataset.workspaces.find((item) => item.id === auth.workspaceId);
  if (!workspace) {
    throw new UnknownWorkspaceError(auth.workspaceId, dataset.workspaces.map((item) => item.id));
  }

  const explicitAuthorizer = input[authorizerField]?.trim();
  const claimedUserId = auth.claims?.sub;
  if (claimedUserId) {
    if (claimedUserId !== workspace.ownerId) {
      throw new Error("Only the workspace owner can manage owner elevation.");
    }
    if (explicitAuthorizer && explicitAuthorizer !== claimedUserId) {
      throw new Error(`${authorizerField} must match the verified hub-token subject.`);
    }
    return { workspaceId: auth.workspaceId, actorId: auth.actorId, ownerId: claimedUserId };
  }

  // No verified subject (local unauthenticated mode): the acting actor decides, not the typed id.
  if (!auth.actorId) {
    throw new Error("Only the workspace owner can manage owner elevation.");
  }
  const ownerId = resolveCoreOwnerElevationAuthorizer(dataset, {
    workspaceId: auth.workspaceId,
    principalId: auth.actorId,
    claimed: explicitAuthorizer || undefined,
    field: authorizerField
  });
  return { workspaceId: auth.workspaceId, actorId: auth.actorId, ownerId };
}

function resolveAuthenticatedElevationActor(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}, dataset: HubDataset): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input, dataset.actors);
  const actorId = auth.actorId ?? input.actorId;
  if (!actorId) {
    throw new Error("actorId is required for owner-elevation operations.");
  }
  return { workspaceId: auth.workspaceId, actorId };
}

/**
 * elevation domain tools — the "sudo mode" surface for MCP clients (Claude Desktop / ChatGPT
 * Desktop). Grants let the workspace owner hand a connected agent account-owner-level powers
 * (workspace/project lifecycle, member/seat/identity management) that the agent does NOT inherit
 * from its seat role. Two enforcement layers stand behind these tools: the Cedar policy facet gates
 * the agent's own tool calls (see the harness), and the requireOwnerElevation store guard inside the
 * elevated operations below hard-blocks even a direct store caller without a live grant.
 */
export function registerElevationTools(): void {


registerTool(
  "hub_grant_owner_elevation",
  "Grant a connected agent account-owner-level elevation ('sudo mode') at a tier (build ⊂ admin ⊂ root). Owner-only: the grantor is derived from the calling identity (the verified hub-token subject, or the calling agent's workspace member) and must be the workspace owner; grantedBy is an optional confirmation and a value naming anyone else is refused. The grant is persistent until revoked. For governed delete/mint tools, binding policy still requires a per-action approval even under root; active yolo records that approval recommendation without enforcing it. Elevation does not make unavailable tools executable.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    // The agent identity the grant is minted FOR (defaults to the calling actor).
    targetActorId: z.string().optional(),
    tier: ownerElevationTierSchema,
    // Optional confirmation only. The grantor is derived (verified token subject, else the acting
    // actor's workspace member) and must be the workspace owner; a different value is refused.
    grantedBy: z.string().optional(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = resolveOwnerElevationAuthorizer(input, "grantedBy", handlerContext.dataset);
    const targetActorId = input.targetActorId ?? auth.actorId;
    if (!targetActorId) {
      throw new Error("targetActorId is required when the calling actor is not bound.");
    }
    // The governed call runs as the ACTING actor (core derives the grantor from it). Only a verified
    // owner token that carries no actor falls back to the target, which core requires to be owner-held.
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId: auth.actorId ?? targetActorId }, "hub.grant_owner_elevation", {
      targetActorId,
      tier: input.tier,
      grantedBy: auth.ownerId,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_revoke_owner_elevation",
  "Revoke an owner-elevation grant by id, instantly disabling the agent's sudo mode. Owner-only: the revoker is derived from the calling identity and must be the workspace owner; revokedBy is an optional confirmation and a value naming anyone else is refused.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    grantId: z.string(),
    revokedBy: z.string().optional(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = resolveOwnerElevationAuthorizer(input, "revokedBy", handlerContext.dataset);
    const grant = handlerContext.store.snapshot().ownerElevationGrants.find(
      (item) => item.id === input.grantId && item.workspaceId === auth.workspaceId
    );
    // Run as the ACTING actor; only a verified owner token without an actor falls back to the grant's agent.
    const actorId = auth.actorId ?? grant?.actorId;
    if (!actorId) throw new Error("actorId is required to revoke an owner-elevation grant through governance.");
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId }, "hub.revoke_owner_elevation", {
      grantId: input.grantId,
      revokedBy: auth.ownerId,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_get_owner_elevation",
  "Read the owner-elevation posture for an agent: the strongest active tier and the capabilities it unlocks, plus the full grant history (active and revoked/expired). Use this to answer 'is sudo mode on for this agent and what can it do'.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    targetActorId: z.string().optional(),
    activeOnly: z.boolean().optional().default(false),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input, handlerContext.store.snapshot().actors);
    const targetActorId = input.targetActorId ?? auth.actorId ?? input.actorId;
    if (!targetActorId) {
      throw new Error("targetActorId is required when the calling actor is not bound.");
    }
    const dataset = handlerContext.store.snapshot();
    const resolved = resolveOwnerElevation(dataset, auth.workspaceId, targetActorId);
    const grants = listOwnerElevationGrants(dataset, auth.workspaceId, {
      actorId: targetActorId,
      activeOnly: input.activeOnly
    });
    return jsonResponse({
      actorId: targetActorId,
      enabled: Boolean(resolved.tier),
      tier: resolved.tier ?? null,
      capabilities: resolved.capabilities,
      activeGrant: resolved.grant ?? null,
      grants
    });
  }
);


registerTool(
  "hub_create_project",
  "Create a project on behalf of the workspace owner — an owner-level operation requiring a live elevation grant carrying project.create. The new project is owned by the workspace owner (never the agent). Hard-blocked when sudo mode is disabled for the calling agent.",
  {
    workspaceId: z.string().optional(),
    name: z.string(),
    slug: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = resolveAuthenticatedElevationActor(input, handlerContext.dataset);
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId: auth.actorId }, "hub.create_project", {
      name: input.name,
      slug: input.slug
    });
  }
);


registerTool(
  "hub_rename_project",
  "Rename a project — an owner-level operation requiring a live elevation grant carrying project.rename. The project id and slug stay stable; only the display name changes. Hard-blocked when sudo mode is disabled for the calling agent.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string(),
    name: z.string(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = resolveAuthenticatedElevationActor(input, handlerContext.dataset);
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId: auth.actorId }, "hub.rename_project", {
      projectId: input.projectId,
      name: input.name
    });
  }
);

}
