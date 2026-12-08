import { authenticateMcpRequest } from "../auth.js";
import {
  createReceipt,
  defaultSeatTemplateForOnboarding,
  effectiveSeatPolicy,
  listAgentRegistrationsForScope,
  listSeatProfilesForScope,
  listSeatTemplates,
  listWorkspaceMembers,
  renderSeatProfileInjection,
  resolveSeatProfileContext,
  sha256
} from "@serai/core";
import type { AgentSurface } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  assignableSeatRoleSchema,
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  resourceAudienceSchema,
  riskSchema,
  seatProfileEventTypeSchema,
  seatProfileInjectionModeSchema,
  seatProfileStatusSchema,
  seatProfileVisibilitySchema,
  seatRoleSchema,
  seatTemplateCapabilitiesSchema,
  seatTemplateStatusSchema,
  seatTemplateToolDefaultSchema,
  soulInjectionLifecycleSchema
} from "../server-context.js";

function governedCrewIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  if (!auth.actorId) throw new Error("actorId is required for governed crew/member mutations.");
  return { workspaceId: auth.workspaceId, actorId: auth.actorId };
}

/** crew domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerCrewTools(): void {


registerTool(
  "hub_resolve_crew_context",
  "Resolve the seat profile (crew member) bound to an agent for a session/surface, plus the rendered operator injection text and the context stack.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    sessionId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    lifecycle: soulInjectionLifecycleSchema.default("session-start"),
    limit: z.number().int().positive().max(20).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const operator = resolveSeatProfileContext(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      sessionId: input.sessionId,
      surface: input.surface as AgentSurface,
      lifecycle: input.lifecycle,
      limit: input.limit
    });
    const bundle = handlerContext.store.getContext({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      limit: input.limit
    });
    if (!auth.actorId) throw new Error("actorId is required for crew context receipts.");
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      toolName: "hub_resolve_crew_context",
      riskLevel: "read",
      status: "executed",
      outputHash: sha256(operator),
      input
    }));

    return jsonResponse({
      operator,
      markdown: renderSeatProfileInjection(operator),
      contextStack: bundle.contextStack,
      receipt
    });
  }
);


registerTool(
  "hub_list_seat_profiles",
  "List seat profiles in the requested scope along with active agent registrations.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const profiles = listSeatProfilesForScope(handlerContext.store.snapshot(), auth.workspaceId, input.projectId);
    const registrations = listAgentRegistrationsForScope(handlerContext.store.snapshot(), auth.workspaceId, input.projectId, "all");
    return jsonResponse({ profiles, registrations });
  }
);


registerTool(
  "hub_create_seat_profile",
  "Create a seat profile (crew member) bound to a workspace member. Adapts agent name, tone, and language preferences without overriding system, safety, approval, or factual memory rules.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    memberId: z.string(),
    preferredName: z.string(),
    legalName: z.string().optional(),
    handle: z.string().optional(),
    pronouns: z.string().optional(),
    avatar: z.string().optional(),
    roleSummary: z.string().optional(),
    languages: z.array(z.string()).optional(),
    timezone: z.string().optional(),
    briefing: z.string().optional(),
    toneTags: z.array(z.string()).optional(),
    expertiseTags: z.array(z.string()).optional(),
    boundaries: z.array(z.string()).optional(),
    anchors: z.array(z.string()).optional(),
    status: seatProfileStatusSchema.default("draft"),
    visibility: seatProfileVisibilitySchema.default("workspace"),
    injectionMode: seatProfileInjectionModeSchema.default("session-start"),
    appliesToSurfaces: z.array(agentSurfaceSchema).optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_seat_profile", {
      memberId: input.memberId,
      preferredName: input.preferredName,
      legalName: input.legalName,
      handle: input.handle,
      pronouns: input.pronouns,
      avatar: input.avatar,
      roleSummary: input.roleSummary,
      languages: input.languages,
      timezone: input.timezone,
      briefing: input.briefing,
      toneTags: input.toneTags,
      expertiseTags: input.expertiseTags,
      boundaries: input.boundaries,
      anchors: input.anchors,
      status: input.status,
      visibility: input.visibility,
      injectionMode: input.injectionMode,
      appliesToSurfaces: input.appliesToSurfaces,
      sourceReceiptIds: input.sourceReceiptIds,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_list_seat_templates",
  "List seat templates (positions) available in the workspace — owner-authored ones merged with the four built-in system positions. Optionally resolves the effective policy for each active member. Returns at most `limit` (default 200, maximum 1000) templates and member policies; `total` counts every template.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    includeArchived: z.boolean().optional(),
    includeMemberPolicies: z.boolean().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const dataset = handlerContext.store.snapshot();
    const templates = listSeatTemplates(dataset, auth.workspaceId, {
      includeArchived: input.includeArchived,
      projectId: input.projectId
    });
    const defaultTemplate = defaultSeatTemplateForOnboarding(dataset, auth.workspaceId, { projectId: input.projectId });
    const memberPolicies = input.includeMemberPolicies
      ? dataset.members
          .filter((member) => member.workspaceId === auth.workspaceId)
          .map((member) => effectiveSeatPolicy(dataset, auth.workspaceId, member, { projectId: input.projectId }))
      : undefined;
    // Same page size as GET /api/positions (default 200, maximum 1000).
    const limit = Math.min(1000, Math.max(1, Math.floor(input.limit ?? 200)));
    return jsonResponse({
      templates: templates.slice(0, limit),
      total: templates.length,
      defaultTemplateKey: defaultTemplate?.key,
      memberPolicies: memberPolicies?.slice(0, limit)
    });
  }
);


registerTool(
  "hub_create_seat_template",
  "Create an owner-defined position with default role, risk ceiling, capability grants, data-sharing audience, and tool allow/ask/deny defaults. Capabilities and risk ceiling are clamped to the base role (a position can only tighten, never escalate). Requires an admin-capable identity.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    key: z.string().optional(),
    label: z.string(),
    description: z.string().optional(),
    baseRole: assignableSeatRoleSchema,
    riskCeiling: riskSchema.optional(),
    defaultAudience: resourceAudienceSchema.optional(),
    capabilities: seatTemplateCapabilitiesSchema.optional(),
    toolDefaults: z.array(seatTemplateToolDefaultSchema).optional(),
    isDefault: z.boolean().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_seat_template", {
      key: input.key,
      label: input.label,
      description: input.description,
      baseRole: input.baseRole,
      riskCeiling: input.riskCeiling,
      defaultAudience: input.defaultAudience,
      capabilities: input.capabilities,
      toolDefaults: input.toolDefaults,
      isDefault: input.isDefault,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_update_seat_template",
  "Update or archive a seat template by key. Editing a built-in system position materialises a workspace override that shadows it. Requires an admin-capable identity.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    key: z.string(),
    label: z.string().optional(),
    description: z.string().optional(),
    baseRole: assignableSeatRoleSchema.optional(),
    riskCeiling: riskSchema.optional(),
    defaultAudience: resourceAudienceSchema.optional(),
    capabilities: seatTemplateCapabilitiesSchema.optional(),
    toolDefaults: z.array(seatTemplateToolDefaultSchema).optional(),
    isDefault: z.boolean().optional(),
    status: seatTemplateStatusSchema.optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.update_seat_template", {
      key: input.key,
      label: input.label,
      description: input.description,
      baseRole: input.baseRole,
      riskCeiling: input.riskCeiling,
      defaultAudience: input.defaultAudience,
      capabilities: input.capabilities,
      toolDefaults: input.toolDefaults,
      isDefault: input.isDefault,
      status: input.status
    });
  }
);


registerTool(
  "hub_onboard_seat_from_template",
  "Invite a new seat under a position. The member inherits the position's base role (unless overridden) and its tool defaults are materialised as role-scoped trust presets. Requires an admin-capable identity.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    templateKey: z.string(),
    role: assignableSeatRoleSchema.optional(),
    userId: z.string().optional(),
    inviteEmail: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.onboard_seat_from_template", {
      templateKey: input.templateKey,
      role: input.role,
      userId: input.userId,
      inviteEmail: input.inviteEmail
    });
  }
);


registerTool(
  "hub_record_seat_profile_event",
  "Record a receipt-backed evolution event on a seat profile (human note, agent reflection, binding change, etc.).",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    profileId: z.string(),
    eventType: seatProfileEventTypeSchema.default("agent-reflection"),
    summary: z.string(),
    body: z.string().optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.record_seat_profile_event", {
      profileId: input.profileId,
      eventType: input.eventType,
      summary: input.summary,
      body: input.body,
      sourceReceiptIds: input.sourceReceiptIds
    });
  }
);


registerTool(
  "hub_bind_agent_to_seat",
  "Bind an external agent (HubActor) to a seat profile for a session. The receipt is the audit anchor; the registration is the 'Run As' link. When provided, expiresAt must be an ISO-8601 timestamp with a zone.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string(),
    seatProfileId: z.string(),
    boundBy: z.string().optional(),
    expiresAt: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.bind_agent_to_seat", {
      seatProfileId: input.seatProfileId,
      boundBy: input.boundBy,
      sessionId: input.sessionId,
      expiresAt: input.expiresAt,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_revoke_agent_registration",
  "Revoke an active agent-to-seat registration. Future hub_resolve_crew_context calls for this actor/session will no longer return the bound seat.",
  {
    workspaceId: z.string().optional(),
    registrationId: z.string(),
    actorId: z.string().optional(),
    revokedBy: z.string().optional(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.revoke_agent_registration", {
      registrationId: input.registrationId,
      revokedBy: input.revokedBy,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_list_members",
  "List workspace members and invite lifecycle rows for a workspace.",
  {
    workspaceId: z.string().optional(),
    actorId: z.string().optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse({ members: listWorkspaceMembers(handlerContext.store.snapshot(), auth.workspaceId) });
  }
);


registerTool(
  "hub_invite_member",
  "Create a pending workspace member invite. The row is status=invited until a Supabase auth user id is activated.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    role: seatRoleSchema.default("viewer"),
    userId: z.string().optional(),
    inviteEmail: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.invite_member", {
      role: input.role,
      userId: input.userId,
      inviteEmail: input.inviteEmail
    });
  }
);


registerTool(
  "hub_activate_member",
  "Activate a pending workspace member invite by attaching the Supabase auth user id.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    memberId: z.string(),
    userId: z.string(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.activate_member", {
      memberId: input.memberId,
      userId: input.userId
    });
  }
);


registerTool(
  "hub_change_member_role",
  "Change a workspace member role. Workspace owner reassignment is deliberately not handled here.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    memberId: z.string(),
    role: assignableSeatRoleSchema.default("viewer"),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.change_member_role", {
      memberId: input.memberId,
      role: input.role
    });
  }
);


registerTool(
  "hub_disable_member",
  "Disable a workspace member without deleting the audit row or linked receipts.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    memberId: z.string(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedCrewIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.disable_member", {
      memberId: input.memberId,
      reason: input.reason
    });
  }
);

}
