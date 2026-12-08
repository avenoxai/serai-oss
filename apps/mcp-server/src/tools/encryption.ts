import { authenticateMcpRequest } from "../auth.js";
import { buildEncryptionPosture } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  keyScopeSchema,
  registerTool,
  sensitivitySchema
} from "../server-context.js";

/** encryption domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerEncryptionTools(): void {


registerTool(
  "hub_get_encryption_posture",
  "Return key posture and encrypted payload metadata. Key material and ciphertext are never returned to agents by this posture endpoint.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    return jsonResponse(buildEncryptionPosture(handlerContext.store.snapshot(), input.workspaceId, input.projectId));
  }
);


registerTool(
  "hub_encrypt_payload",
  "Encrypt a sensitive context excerpt or metadata payload for storage. Returns ciphertext but never returns key material.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    keyId: z.string().optional(),
    keyScope: keyScopeSchema.default("project"),
    resourceType: z.string().default("context-excerpt"),
    sensitivity: sensitivitySchema.default("sensitive"),
    plaintext: z.string(),
    aad: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = input.actorId ?? auth.actorId;
    if (!actorId) throw new Error("actorId is required for governed encryption writes.");
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId }, "hub.encrypt_payload", {
      keyId: input.keyId,
      keyScope: input.keyScope,
      resourceType: input.resourceType,
      sensitivity: input.sensitivity,
      plaintext: input.plaintext,
      aad: input.aad
    });
  }
);


registerTool(
  "hub_decrypt_payload",
  "Decrypt a sealed payload only through hub policy. This returns scoped plaintext, not key material.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    keyId: z.string().optional(),
    sealedPayload: z.unknown(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    return invokeGovernedMcpTool(input, "hub.decrypt_payload", {
      sealedPayload: input.sealedPayload,
      keyId: input.keyId
    });
  }
);

}
