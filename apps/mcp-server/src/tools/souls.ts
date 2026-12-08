import { authenticateMcpRequest } from "../auth.js";
import { createReceipt, DEMO_SOUL_PROFILE_ID, renderSoulInjection, resolveAgentFirstContract, resolveSoulContext, sha256, workspaceJevScorerEnabled } from "@serai/core";
import type { AgentSurface } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  soulEventTypeSchema,
  soulInjectionLifecycleSchema,
  soulInjectionModeSchema,
  soulStatusSchema,
  soulVisibilitySchema
} from "../server-context.js";

function governedSoulIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed Soul mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

/** souls domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerSoulsTools(): void {


registerTool(
  "hub_get_agent_first_contract",
  "Return the agent-first execution boundary: external LLM agents drive reasoning and actions; Serai governs context, mem0 memory custody, tools, policy, receipts, versions, and approvals.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    // P2.R4: caller-supplied cached hash. The agent replays the contractHash it
    // last received so a warm session omits the full contract blob.
    knownContractHash: z.string().optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    // P2.R4: warm short-circuit. "known" → { contractStatus, contractHash } only;
    // cold/changed → the full contract under .agentFirst. Warm calls are still audited.
    const result = resolveAgentFirstContract({
      surface: input.surface as AgentSurface,
      actorId: auth.actorId,
      projectId: input.projectId,
      knownContractHash: input.knownContractHash,
      typedScorerEnabled: workspaceJevScorerEnabled(handlerContext.store.snapshot(), auth.workspaceId)
    });
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId ?? "agent_unknown",
      toolName: "hub_get_agent_first_contract",
      riskLevel: "read",
      status: "executed",
      outputHash: sha256(result),
      input
    }));

    return jsonResponse({ ...result, receipt });
  }
);


registerTool(
  "hub_get_soul_context",
  "Return the active optional Soul persona context for a workspace/project/surface lifecycle, plus renderable injection text.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    lifecycle: soulInjectionLifecycleSchema.default("session-start"),
    limit: z.number().int().positive().max(20).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const soul = resolveSoulContext(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      surface: input.surface as AgentSurface,
      lifecycle: input.lifecycle,
      limit: input.limit
    });
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId ?? "agent_unknown",
      toolName: "hub_get_soul_context",
      riskLevel: "read",
      status: "executed",
      outputHash: sha256(soul),
      input
    }));

    return jsonResponse({ soul, markdown: renderSoulInjection(soul), receipt });
  }
);


registerTool(
  "hub_create_soul_profile",
  "Create a Soul profile candidate. Soul is optional persona continuity; it never overrides facts, skills, approval gates, or safety policy.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    name: z.string(),
    summary: z.string(),
    body: z.string(),
    status: soulStatusSchema.default("draft"),
    visibility: soulVisibilitySchema.default("project"),
    injectionMode: soulInjectionModeSchema.default("session-start"),
    appliesToSurfaces: z.array(agentSurfaceSchema).optional(),
    toneTags: z.array(z.string()).optional(),
    boundaries: z.array(z.string()).optional(),
    anchors: z.array(z.string()).optional(),
    evolveFromMemory: z.boolean().optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSoulIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_soul_profile", {
      name: input.name,
      summary: input.summary,
      body: input.body,
      status: input.status,
      visibility: input.visibility,
      injectionMode: input.injectionMode,
      appliesToSurfaces: input.appliesToSurfaces,
      toneTags: input.toneTags,
      boundaries: input.boundaries,
      anchors: input.anchors,
      evolveFromMemory: input.evolveFromMemory,
      sourceReceiptIds: input.sourceReceiptIds,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_record_soul_event",
  "Record a receipt-backed Soul evolution event such as a human note, agent reflection, compaction update, or import.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    // Omitted -> the demo sentinel, which the hub resolves to the scope's active Soul profile.
    profileId: z.string().default(DEMO_SOUL_PROFILE_ID),
    eventType: soulEventTypeSchema.default("agent-reflection"),
    summary: z.string(),
    body: z.string().optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSoulIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.record_soul_event", {
      profileId: input.profileId,
      eventType: input.eventType,
      summary: input.summary,
      body: input.body,
      sourceReceiptIds: input.sourceReceiptIds
    });
  }
);

}
