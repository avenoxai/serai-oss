import { authenticateMcpRequest } from "../auth.js";
import { enableConnector, mergeContextSourceExcludeGlobs } from "@serai/core";
import type { IntegrationProvider, RiskLevel } from "@serai/core";
import { z } from "zod";
import {
  authInputSchema,
  contextSourceTypeSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  integrationProviderSchema,
  jsonResponse,
  mcpTransportSchema,
  registerTool,
  riskSchema,
} from "../server-context.js";

function governedConnectorIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = input.actorId ?? auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed connector/context-source mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

/** connectors domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerConnectorsTools(): void {


registerTool(
  "hub_register_mcp_connection",
  "Register a user-supplied MCP connection candidate as a permissioned agent. Requires an admin-capable workspace role.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    name: z.string(),
    transport: mcpTransportSchema.default("stdio"),
    endpoint: z.string().optional(),
    credentialRef: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedConnectorIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.register_mcp_connection", {
      projectId: input.projectId,
      name: input.name,
      transport: input.transport,
      endpoint: input.endpoint,
      credentialRef: input.credentialRef
    });
  }
);


registerTool(
  "hub_enable_connector",
  "Enable a Composio, MCP, native, or manual connector candidate as a permissioned agent. Requires an admin-capable workspace role.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    provider: integrationProviderSchema.default("composio"),
    appSlug: z.string(),
    displayName: z.string().optional(),
    providerConnectionId: z.string().optional(),
    credentialRef: z.string().optional(),
    toolSlugs: z.array(z.string()).optional(),
    toolDefinitions: z.array(z.record(z.unknown())).optional(),
    authConfigId: z.string().optional(),
    callbackUrl: z.string().optional(),
    query: z.string().optional(),
    maxTools: z.number().int().positive().max(1000).optional(),
    riskLevel: riskSchema.default("write"),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedConnectorIdentity(input);
    const provider = input.provider as IntegrationProvider;
    const preflight = enableConnector({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      provider,
      appSlug: input.appSlug,
      displayName: input.displayName,
      providerConnectionId: input.providerConnectionId,
      credentialRef: input.credentialRef,
      toolSlugs: input.toolSlugs,
      toolDefinitions: input.toolDefinitions,
      riskLevel: input.riskLevel as RiskLevel,
      authConfigId: input.authConfigId
    });
    if (preflight.decision === "block") {
      return jsonResponse({ ...preflight, receipt: handlerContext.store.appendReceipt(preflight.receipt) });
    }

    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.enable_connector", {
      provider,
      appSlug: input.appSlug,
      displayName: input.displayName,
      providerConnectionId: input.providerConnectionId,
      credentialRef: input.credentialRef,
      toolSlugs: input.toolSlugs,
      toolDefinitions: input.toolDefinitions,
      riskLevel: input.riskLevel,
      authConfigId: input.authConfigId,
      callbackUrl: input.callbackUrl,
      query: input.query,
      maxTools: input.maxTools
    });
  }
);


registerTool(
  "hub_register_context_source",
  "Register a vault, markdown folder, repo, MCP resource, or upload as a scoped context source.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    type: contextSourceTypeSchema,
    name: z.string(),
    rootUri: z.string(),
    alias: z.string().optional(),
    includeGlobs: z.array(z.string()).optional(),
    excludeGlobs: z.array(z.string()).optional(),
    indexStrategy: z.enum(["watch", "manual", "scheduled"]).default("manual"),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedConnectorIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.register_context_source", {
      projectId: input.projectId,
      type: input.type,
      name: input.name,
      rootUri: input.rootUri,
      alias: input.alias,
      includeGlobs: input.includeGlobs ?? ["**/*.md"],
      excludeGlobs: mergeContextSourceExcludeGlobs(input.excludeGlobs),
      indexStrategy: input.indexStrategy
    });
  }
);

}
