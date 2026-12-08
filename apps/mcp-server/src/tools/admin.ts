import { createHubToken, getHubTokenSecret, resolveHubTokenUserId } from "@serai/core";
import { z } from "zod";
import {
  assertCanIssueHubToken,
  jsonResponse,
  registerTool,
} from "../server-context.js";

/** admin domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerAdminTools(): void {


registerTool(
  "hub_create_hub_token",
  "Create a short-lived JWT bound to a Supabase user, workspace, optional project, and optional actor. Authenticated deployments require an issuerKey bootstrap secret.",
  {
    workspaceId: z.string(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    userId: z.string().optional(),
    expiresInSeconds: z.number().int().positive().max(3600).default(900),
    issuerKey: z.string().optional()
  },
  async (input, handlerContext) => {
    assertCanIssueHubToken(input.issuerKey);
    const secret = getHubTokenSecret();
    if (!secret) throw new Error("hub_create_hub_token requires SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET.");
    const snapshot = handlerContext.store.snapshot();
    const userId = resolveHubTokenUserId({ explicitUserId: input.userId, workspaceId: input.workspaceId, actorId: input.actorId, actors: snapshot.actors, workspaces: snapshot.workspaces });
    if (!userId) throw new Error("hub_create_hub_token requires userId when actorId does not resolve to an owner.");
    const result = createHubToken({
      secret,
      userId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      expiresInSeconds: input.expiresInSeconds
    });
    return jsonResponse(
      { ...result, authorizationHeader: `Bearer ${result.token}` },
      undefined,
      { issuedCapability: "hub-token" }
    );
  }
);

}
