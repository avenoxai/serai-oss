import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowArray,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import type {
  AgentRegistration,
  SeatProfile,
  SeatProfileEvolutionEvent,
  SeatTemplate,
  SoulEvolutionEvent,
  SoulProfile
} from "../../types.js";

export function appendSoulProfile(ctx: SupabaseStoreContext, profile: SoulProfile): SoulProfile {
  // Upsert by id — the SQL persist already upserts soul_profiles, so the in-memory
  // mirror must not duplicate a re-appended profile (e.g. uninstall archiving).
  const index = ctx.dataset.soulProfiles.findIndex((item) => item.id === profile.id);
  if (index >= 0) {
    ctx.dataset.soulProfiles[index] = profile;
  } else {
    ctx.dataset.soulProfiles.push(profile);
  }
  ctx.enqueue(() => persistSoulProfile(ctx, profile));
  return profile;
}

export function appendSoulEvent(ctx: SupabaseStoreContext, event: SoulEvolutionEvent): SoulEvolutionEvent {
  ctx.dataset.soulEvents.push(event);
  ctx.enqueue(() => persistSoulEvent(ctx, event));
  return event;
}

export function appendSeatTemplate(ctx: SupabaseStoreContext, template: SeatTemplate): SeatTemplate {
  const index = ctx.dataset.seatTemplates.findIndex((item) => item.id === template.id);
  if (index >= 0) {
    ctx.dataset.seatTemplates[index] = template;
  } else {
    ctx.dataset.seatTemplates.push(template);
  }
  // Enqueue the durable write so createSeatTemplate/updateSeatTemplate actually reach
  // Supabase — without this the in-memory row is lost on the next process/refresh.
  ctx.enqueue(() => persistSeatTemplate(ctx, template));
  return template;
}

export async function persistSoulProfile(ctx: SupabaseStoreContext, profile: SoulProfile) {
  const scope = await ctx.resolveScope(profile.workspaceId, profile.projectId);
  await ctx.upsert("soul_profiles", {
    id: isUuid(profile.id) ? profile.id : deterministicUuid(`soul:${profile.id}`),
    ...scopedRow(scope, profile),
    owner_id: scope.ownerId,
    name: profile.name,
    summary: profile.summary,
    body: profile.body,
    status: profile.status,
    visibility: profile.visibility,
    injection_mode: profile.injectionMode,
    applies_to_surfaces: profile.appliesToSurfaces,
    tone_tags: profile.toneTags,
    boundaries: profile.boundaries,
    anchors: profile.anchors,
    evolve_from_memory: profile.evolveFromMemory,
    source_receipt_ids: profile.sourceReceiptIds.filter(isUuid),
    metadata: profile.metadata ?? {},
    created_at: profile.createdAt,
    updated_at: profile.updatedAt
  });
}

export async function persistSoulEvent(ctx: SupabaseStoreContext, event: SoulEvolutionEvent) {
  const refs = event.actorId ? await ctx.resolveActorRefs({ ...event, actorId: event.actorId }) : await ctx.resolveScope(event.workspaceId, event.projectId);
  await ctx.upsert("soul_events", {
    id: isUuid(event.id) ? event.id : deterministicUuid(`soul-event:${event.id}`),
    ...scopedRow(refs, event),
    owner_id: refs.ownerId,
    profile_id: isUuid(event.profileId) ? event.profileId : deterministicUuid(`soul:${event.profileId}`),
    actor_id: "actorId" in refs ? refs.actorId : null,
    event_type: event.eventType,
    summary: event.summary,
    body: event.body ?? null,
    source_receipt_ids: event.sourceReceiptIds.filter(isUuid),
    created_at: event.createdAt
  });
}

export async function persistSeatProfile(ctx: SupabaseStoreContext, profile: SeatProfile) {
  const scope = await ctx.resolveScope(profile.workspaceId, profile.projectId);
  await ctx.upsert("seat_profiles", {
    id: isUuid(profile.id) ? profile.id : deterministicUuid(`seat:${profile.id}`),
    ...scopedRow(scope, profile),
    member_id: isUuid(profile.memberId) ? profile.memberId : deterministicUuid(`member:${profile.memberId}`),
    owner_id: scope.ownerId,
    preferred_name: profile.preferredName,
    legal_name: profile.legalName ?? null,
    handle: profile.handle ?? null,
    pronouns: profile.pronouns ?? null,
    avatar: profile.avatar ?? null,
    role_summary: profile.roleSummary ?? null,
    languages: profile.languages,
    timezone: profile.timezone ?? null,
    briefing: profile.briefing,
    tone_tags: profile.toneTags,
    expertise_tags: profile.expertiseTags,
    boundaries: profile.boundaries,
    anchors: profile.anchors,
    status: profile.status,
    visibility: profile.visibility,
    injection_mode: profile.injectionMode,
    applies_to_surfaces: profile.appliesToSurfaces,
    source_receipt_ids: profile.sourceReceiptIds.filter(isUuid),
    metadata: profile.metadata ?? {},
    created_at: profile.createdAt,
    updated_at: profile.updatedAt
  });
}

export async function persistSeatTemplate(ctx: SupabaseStoreContext, template: SeatTemplate) {
  const scope = await ctx.resolveScope(template.workspaceId, template.projectId);
  await ctx.upsert("seat_templates", {
    id: isUuid(template.id) ? template.id : deterministicUuid(`seat-template:${template.id}`),
    ...scopedRow(scope, template),
    owner_id: scope.ownerId,
    key: template.key,
    label: template.label,
    description: template.description ?? null,
    source: template.source,
    status: template.status,
    base_role: template.baseRole,
    risk_ceiling: template.riskCeiling,
    default_audience: template.defaultAudience,
    capabilities: template.capabilities,
    tool_defaults: template.toolDefaults,
    is_default: template.isDefault ?? false,
    created_by: template.createdBy && isUuid(template.createdBy) ? template.createdBy : null,
    source_receipt_ids: (template.sourceReceiptIds ?? []).filter(isUuid),
    metadata: template.metadata ?? {},
    created_at: template.createdAt,
    updated_at: template.updatedAt
  });
}

export async function persistSeatProfileEvent(ctx: SupabaseStoreContext, event: SeatProfileEvolutionEvent) {
  const refs = event.actorId ? await ctx.resolveActorRefs({ ...event, actorId: event.actorId }) : await ctx.resolveScope(event.workspaceId, event.projectId);
  await ctx.upsert("seat_profile_events", {
    id: isUuid(event.id) ? event.id : deterministicUuid(`seat-event:${event.id}`),
    ...scopedRow(refs, event),
    owner_id: refs.ownerId,
    profile_id: isUuid(event.profileId) ? event.profileId : deterministicUuid(`seat:${event.profileId}`),
    actor_id: "actorId" in refs ? refs.actorId : null,
    event_type: event.eventType,
    summary: event.summary,
    body: event.body ?? null,
    source_receipt_ids: event.sourceReceiptIds.filter(isUuid),
    created_at: event.createdAt
  });
}

export async function persistAgentRegistration(ctx: SupabaseStoreContext, registration: AgentRegistration) {
  const refs = await ctx.resolveActorRefs(registration);
  await ctx.upsert("agent_registrations", {
    id: isUuid(registration.id) ? registration.id : deterministicUuid(`registration:${registration.id}`),
    ...scopedRow(refs, registration),
    owner_id: refs.ownerId,
    actor_id: refs.actorId,
    seat_profile_id: isUuid(registration.seatProfileId) ? registration.seatProfileId : deterministicUuid(`seat:${registration.seatProfileId}`),
    session_id: registration.sessionId && isUuid(registration.sessionId) ? registration.sessionId : null,
    bound_by: isUuid(registration.boundBy) ? registration.boundBy : refs.actorId,
    bound_at: registration.boundAt,
    expires_at: registration.expiresAt ?? null,
    revoked_at: registration.revokedAt ?? null,
    revoked_by: registration.revokedBy && isUuid(registration.revokedBy) ? registration.revokedBy : null,
    status: registration.status,
    source_receipt_ids: registration.sourceReceiptIds.filter(isUuid),
    metadata: registration.metadata ?? {}
  });
}

export function mapSoulProfileRow(row: DbRecord): SoulProfile {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    summary: String(row.summary ?? ""),
    body: String(row.body ?? ""),
    status: String(row.status) as SoulProfile["status"],
    visibility: String(row.visibility) as SoulProfile["visibility"],
    injectionMode: String(row.injection_mode) as SoulProfile["injectionMode"],
    appliesToSurfaces: getRowArray(row, "applies_to_surfaces") as SoulProfile["appliesToSurfaces"],
    toneTags: getRowArray(row, "tone_tags"),
    boundaries: getRowArray(row, "boundaries"),
    anchors: getRowArray(row, "anchors"),
    evolveFromMemory: Boolean(row.evolve_from_memory),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export function mapSoulEventRow(row: DbRecord): SoulEvolutionEvent {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    profileId: String(row.profile_id),
    actorId: getRowString(row, "actor_id"),
    eventType: String(row.event_type) as SoulEvolutionEvent["eventType"],
    summary: String(row.summary),
    body: getRowString(row, "body"),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    createdAt: String(row.created_at)
  };
}

export function mapSeatProfileRow(row: DbRecord): SeatProfile {
  return {
    ...rowScope(row),
    id: String(row.id),
    memberId: String(row.member_id),
    ownerId: String(row.owner_id),
    preferredName: String(row.preferred_name),
    legalName: getRowString(row, "legal_name"),
    handle: getRowString(row, "handle"),
    pronouns: getRowString(row, "pronouns"),
    avatar: getRowString(row, "avatar"),
    roleSummary: getRowString(row, "role_summary"),
    languages: getRowArray(row, "languages"),
    timezone: getRowString(row, "timezone"),
    briefing: String(row.briefing ?? ""),
    toneTags: getRowArray(row, "tone_tags"),
    expertiseTags: getRowArray(row, "expertise_tags"),
    boundaries: getRowArray(row, "boundaries"),
    anchors: getRowArray(row, "anchors"),
    status: String(row.status) as SeatProfile["status"],
    visibility: String(row.visibility) as SeatProfile["visibility"],
    injectionMode: String(row.injection_mode) as SeatProfile["injectionMode"],
    appliesToSurfaces: getRowArray(row, "applies_to_surfaces") as SeatProfile["appliesToSurfaces"],
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

export const mapSeatTemplateRow = (row: DbRecord): SeatTemplate => ({
  ...rowScope(row),
  id: String(row.id),
  key: String(row.key),
  label: String(row.label),
  description: getRowString(row, "description"),
  source: String(row.source) as SeatTemplate["source"],
  status: String(row.status) as SeatTemplate["status"],
  baseRole: String(row.base_role) as SeatTemplate["baseRole"],
  riskCeiling: String(row.risk_ceiling) as SeatTemplate["riskCeiling"],
  defaultAudience: String(row.default_audience) as SeatTemplate["defaultAudience"],
  capabilities: getRowObject(row, "capabilities") as unknown as SeatTemplate["capabilities"],
  // tool_defaults is a jsonb array of OBJECTS — read it raw (getRowArray stringifies
  // each element, which would corrupt the tool-default records into "[object Object]").
  toolDefaults: (Array.isArray(row.tool_defaults) ? row.tool_defaults : []) as unknown as SeatTemplate["toolDefaults"],
  isDefault: Boolean(row.is_default),
  createdBy: getRowString(row, "created_by"),
  sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
  metadata: getRowObject(row, "metadata"),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at)
});

export function mapSeatEventRow(row: DbRecord): SeatProfileEvolutionEvent {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    profileId: String(row.profile_id),
    actorId: getRowString(row, "actor_id"),
    eventType: String(row.event_type) as SeatProfileEvolutionEvent["eventType"],
    summary: String(row.summary),
    body: getRowString(row, "body"),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    createdAt: String(row.created_at)
  };
}

export function mapRegistrationRow(row: DbRecord): AgentRegistration {
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: String(row.actor_id),
    seatProfileId: String(row.seat_profile_id),
    ownerId: String(row.owner_id),
    sessionId: getRowString(row, "session_id"),
    boundBy: String(row.bound_by),
    boundAt: String(row.bound_at),
    expiresAt: getRowString(row, "expires_at"),
    revokedAt: getRowString(row, "revoked_at"),
    revokedBy: getRowString(row, "revoked_by"),
    status: String(row.status) as AgentRegistration["status"],
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    metadata: getRowObject(row, "metadata")
  };
}
