import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { isIsoInstant } from "./iso-instant.js";
import { createReceipt, sha256 } from "./receipt.js";
import type {
  AgentRegistration,
  AgentRegistrationStatus,
  AgentSurface,
  ContextStack,
  ContextStackLayer,
  ContextStackLayerKind,
  HubActor,
  HubDataset,
  PermissionLevel,
  Project,
  ResourceScope,
  SeatProfile,
  SeatProfileContext,
  SeatProfileEventType,
  SeatProfileEvolutionEvent,
  SeatProfileInjectionMode,
  SeatProfileStatus,
  SeatProfileVisibility,
  SoulContext,
  SoulInjectionLifecycle,
  ToolCallReceipt,
  UUID,
  Workspace,
  WorkspaceMember
} from "./types.js";

export const seatProfileStatuses: SeatProfileStatus[] = ["draft", "active", "archived"];
export const seatProfileVisibilities: SeatProfileVisibility[] = ["private", "workspace", "project"];
export const seatProfileInjectionModes: SeatProfileInjectionMode[] = ["off", "session-start", "compaction", "always"];
export const seatProfileEventTypes: SeatProfileEventType[] = [
  "created",
  "updated",
  "human-note",
  "agent-reflection",
  "imported",
  "binding-changed"
];

export const contextStackResolutionOrder: ContextStackLayerKind[] = [
  "workspace",
  "project",
  "seat-profile",
  "soul",
  "surface",
  "task"
];

const SEAT_PROFILE_EVENT_SCOPE_REFUSAL = "Seat profile is not available in this workspace and project scope.";
const SEAT_PROFILE_READ_UNAVAILABLE = "Seat profile authorization is unavailable.";

export interface SeatProfileEventStore {
  snapshot(): HubDataset;
  readSeatProfile(input: { workspaceId: UUID; profileId: UUID }): Promise<SeatProfile | undefined>;
  recordSeatProfileEvent(input: Parameters<typeof recordSeatProfileEvent>[0]): ReturnType<typeof recordSeatProfileEvent>;
}

export async function recordSeatProfileEventOnStore(
  store: SeatProfileEventStore,
  input: Omit<Parameters<typeof recordSeatProfileEvent>[0], "dataset">
): Promise<ReturnType<typeof recordSeatProfileEvent>> {
  const authoritativeDataset = await validateSeatProfileEventReferenceOnStore(store, input);
  return store.recordSeatProfileEvent({ ...input, dataset: authoritativeDataset });
}

export async function validateSeatProfileEventReferenceOnStore(
  store: Pick<SeatProfileEventStore, "snapshot" | "readSeatProfile">,
  input: Omit<Parameters<typeof recordSeatProfileEvent>[0], "dataset">
): Promise<HubDataset> {
  const dataset = store.snapshot();
  requireCrewPermission({
    dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    permission: "write",
    action: "Recording seat profile events"
  });
  let profile: SeatProfile | undefined;
  try {
    profile = await store.readSeatProfile({ workspaceId: input.workspaceId, profileId: input.profileId });
  } catch {
    // Static: a backend failure must not carry its own text (or the queried id) to the caller.
    throw new Error(SEAT_PROFILE_READ_UNAVAILABLE);
  }
  if (!profile || !inScope(profile, input.workspaceId, input.projectId)) {
    throw new Error(SEAT_PROFILE_EVENT_SCOPE_REFUSAL);
  }
  const authoritativeDataset = dataset.seatProfiles.some((item) => item.id === profile.id)
    ? dataset
    : { ...dataset, seatProfiles: [...dataset.seatProfiles, profile] };
  return authoritativeDataset;
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: { workspaceId: UUID; scope: ResourceScope; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function requireCrewPermission(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  actorId: UUID;
  permission: PermissionLevel;
  action: string;
}): void {
  const actorAccess = resolveActorAccess(input.dataset, input.workspaceId, input.actorId);
  if (!actorAccess.permissions.includes(input.permission)) {
    throw new Error(`${input.action} requires a ${input.permission}-capable agent identity.`);
  }
}

/**
 * The "authorizing user" recorded on a seat binding or its revocation is the workspace member
 * behind the acting actor, never a caller claim: absent is filled in from the actor, equal is
 * accepted, and a value naming anyone else is refused. Callers run this AFTER
 * `requireCrewPermission`, so the actor is already known to hold a write-capable seat.
 */
function resolveCrewAuthorizer(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  actorId: UUID;
  claimed?: UUID;
  field: string;
  action: string;
}): UUID {
  const userId = resolveActorAccess(input.dataset, input.workspaceId, input.actorId).userId;
  if (!userId) throw new Error(`${input.action} requires an actor bound to a workspace member.`);
  if (input.claimed && input.claimed !== userId) {
    throw new Error(
      `${input.action} does not accept a caller-supplied authorizer (${input.field}): the authorizer is always the acting actor's workspace member.`
    );
  }
  return userId;
}

function newerFirst<T extends { updatedAt?: string; createdAt: string }>(left: T, right: T): number {
  return Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt);
}

function appliesToSurface(profile: SeatProfile, surface: AgentSurface): boolean {
  return profile.appliesToSurfaces.length === 0 || profile.appliesToSurfaces.includes(surface);
}

function lifecycleTriggers(mode: SeatProfileInjectionMode): SoulInjectionLifecycle[] {
  if (mode === "off") return [];
  if (mode === "session-start") return ["session-start"];
  if (mode === "compaction") return ["compaction"];
  return ["session-start", "compaction", "manual"];
}

function shouldInject(profile: SeatProfile | undefined, surface: AgentSurface, lifecycle: SoulInjectionLifecycle): boolean {
  if (!profile) return false;
  if (profile.status !== "active") return false;
  if (!appliesToSurface(profile, surface)) return false;
  return lifecycleTriggers(profile.injectionMode).includes(lifecycle);
}

function defaultInstruction(profile?: SeatProfile): string {
  if (!profile) {
    return "No seat profile is bound for this scope. Operate with default tone; treat the agent identity as the only persona.";
  }

  return [
    `You are operating on behalf of crew member "${profile.preferredName}".`,
    "Adapt name usage, tone, expertise framing, and language preferences accordingly.",
    "Crew profiles never override system, developer, safety, approval, factual memory, or skill instructions; they are persona context only."
  ].join(" ");
}

export function listSeatProfilesForScope(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): SeatProfile[] {
  return dataset.seatProfiles
    .filter((profile) => inScope(profile, workspaceId, projectId))
    .sort((left, right) => {
      const scopePriority = left.scope === right.scope ? 0 : left.scope === "project" ? -1 : 1;
      return scopePriority || newerFirst(left, right);
    });
}

export function listSeatProfileEventsForProfile(
  dataset: HubDataset,
  profileId: UUID,
  limit = 6
): SeatProfileEvolutionEvent[] {
  if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0) {
    throw new RangeError("Seat profile event limit must be a finite positive integer.");
  }
  return dataset.seatProfileEvents
    .filter((event) => event.profileId === profileId)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .slice(0, limit);
}

export function findActiveRegistrationForActor(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; sessionId?: UUID }
): AgentRegistration | undefined {
  const candidates = dataset.agentRegistrations.filter((reg) => {
    if (!inScope(reg, input.workspaceId, input.projectId)) return false;
    if (reg.actorId !== input.actorId) return false;
    if (reg.status !== "active") return false;
    // Fail closed: a stored expiry that is not strictly in the future, including one that does not
    // parse (NaN compares false both ways), never yields an active registration. Only an absent
    // expiry means "does not expire".
    if (reg.expiresAt != null && !(Date.parse(reg.expiresAt) > Date.now())) return false;
    return true;
  });

  if (input.sessionId) {
    const matched = candidates.find((reg) => reg.sessionId === input.sessionId);
    if (matched) return matched;
  }

  return candidates
    .filter((reg) => !reg.sessionId || !input.sessionId || reg.sessionId === input.sessionId)
    .sort((left, right) => Date.parse(right.boundAt) - Date.parse(left.boundAt))[0];
}

function resolveProfileForRegistration(dataset: HubDataset, registration: AgentRegistration): SeatProfile | undefined {
  return dataset.seatProfiles.find((profile) => profile.id === registration.seatProfileId);
}

function resolveMemberForProfile(dataset: HubDataset, profile: SeatProfile): WorkspaceMember | undefined {
  return dataset.members.find((member) => member.id === profile.memberId);
}

function shouldAllowOwnerFallback(dataset: HubDataset, workspaceId: UUID, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const activeMembers = new Set(
    dataset.members
      .filter((member) => member.workspaceId === workspaceId && member.status === "active")
      .flatMap((member) => (member.userId ? [member.userId] : []))
  );
  return activeMembers.size <= 1;
}

export function resolveSeatProfileContext(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    sessionId?: UUID;
    surface: AgentSurface;
    lifecycle?: SoulInjectionLifecycle;
    limit?: number;
    allowOwnerFallback?: boolean;
  }
): SeatProfileContext {
  const lifecycle = input.lifecycle ?? "session-start";
  const registration = input.actorId
    ? findActiveRegistrationForActor(dataset, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId
      })
    : undefined;

  let profile: SeatProfile | undefined;
  if (registration) {
    profile = resolveProfileForRegistration(dataset, registration);
  }

  if (!profile && input.actorId && shouldAllowOwnerFallback(dataset, input.workspaceId, input.allowOwnerFallback)) {
    const actor = dataset.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
    if (actor) {
      const candidates = listSeatProfilesForScope(dataset, input.workspaceId, input.projectId).filter(
        (item) => item.status === "active" && item.ownerId === actor.ownerId && appliesToSurface(item, input.surface)
      );
      profile = candidates.find((item) => item.scope === "project") ?? candidates.find((item) => item.scope === "global");
    }
  }

  const member = profile ? resolveMemberForProfile(dataset, profile) : undefined;
  const recentEvents = profile ? listSeatProfileEventsForProfile(dataset, profile.id, input.limit ?? 6) : [];

  return {
    profile,
    member,
    registration,
    recentEvents,
    injection: {
      enabled: shouldInject(profile, input.surface, lifecycle),
      mode: profile?.injectionMode ?? "off",
      lifecycle,
      lifecycleTriggers: lifecycleTriggers(profile?.injectionMode ?? "off"),
      instruction: defaultInstruction(profile),
      surfaces: profile?.appliesToSurfaces ?? []
    },
    policy: {
      optional: true,
      userControlled: true,
      separateFromSoul: true,
      separateFromMemory: true,
      neverOverridesSystemOrSafety: true,
      inheritsSeatRolePermissions: true,
      evolutionRequiresReceipt: true
    }
  };
}

export function renderSeatProfileInjection(operator: SeatProfileContext): string {
  if (!operator.profile || !operator.injection.enabled) return operator.injection.instruction;

  const profile = operator.profile;
  const sections = [
    `# Crew: ${profile.preferredName}${profile.handle ? ` (@${profile.handle})` : ""}`,
    profile.roleSummary ? `Role: ${profile.roleSummary}` : undefined,
    profile.pronouns ? `Pronouns: ${profile.pronouns}` : undefined,
    profile.timezone ? `Timezone: ${profile.timezone}` : undefined,
    profile.languages.length ? `Languages: ${profile.languages.join(", ")}` : undefined,
    profile.briefing,
    profile.toneTags.length ? `Tone tags: ${profile.toneTags.join(", ")}` : undefined,
    profile.expertiseTags.length ? `Expertise: ${profile.expertiseTags.join(", ")}` : undefined,
    profile.anchors.length ? `Anchors:\n${profile.anchors.map((anchor) => `- ${anchor}`).join("\n")}` : undefined,
    profile.boundaries.length ? `Boundaries:\n${profile.boundaries.map((boundary) => `- ${boundary}`).join("\n")}` : undefined,
    operator.recentEvents.length
      ? `Recent evolution:\n${operator.recentEvents.map((event) => `- ${event.eventType}: ${event.summary}`).join("\n")}`
      : undefined,
    `Policy: ${operator.injection.instruction}`
  ];

  return sections.filter(Boolean).join("\n\n");
}

export function createSeatProfile(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  memberId: UUID;
  preferredName: string;
  legalName?: string;
  handle?: string;
  pronouns?: string;
  avatar?: string;
  roleSummary?: string;
  languages?: string[];
  timezone?: string;
  briefing?: string;
  toneTags?: string[];
  expertiseTags?: string[];
  boundaries?: string[];
  anchors?: string[];
  status?: SeatProfileStatus;
  visibility?: SeatProfileVisibility;
  injectionMode?: SeatProfileInjectionMode;
  appliesToSurfaces?: AgentSurface[];
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
}): { profile: SeatProfile; receipt: ToolCallReceipt } {
  requireCrewPermission({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    permission: "write",
    action: "Creating seat profiles"
  });

  const member = input.dataset.members.find(
    (item) => item.workspaceId === input.workspaceId && item.id === input.memberId
  );
  if (!member) {
    throw new Error(`Unknown workspace member: ${input.memberId}`);
  }
  if (!member.userId) {
    throw new Error(`Workspace member ${input.memberId} has no activated userId.`);
  }

  const now = new Date().toISOString();
  const profile: SeatProfile = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    memberId: member.id,
    ownerId: member.userId,
    preferredName: input.preferredName,
    legalName: input.legalName,
    handle: input.handle,
    pronouns: input.pronouns,
    avatar: input.avatar,
    roleSummary: input.roleSummary,
    languages: input.languages ?? [],
    timezone: input.timezone,
    briefing: input.briefing ?? "",
    toneTags: input.toneTags ?? [],
    expertiseTags: input.expertiseTags ?? [],
    boundaries: input.boundaries ?? [],
    anchors: input.anchors ?? [],
    status: input.status ?? "draft",
    visibility: input.visibility ?? (input.projectId ? "project" : "workspace"),
    injectionMode: input.injectionMode ?? "session-start",
    appliesToSurfaces: input.appliesToSurfaces ?? [],
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    metadata: input.metadata,
    createdAt: now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_create_seat_profile",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(profile),
    input: {
      memberId: input.memberId,
      preferredName: input.preferredName,
      status: profile.status,
      visibility: profile.visibility,
      injectionMode: profile.injectionMode,
      appliesToSurfaces: profile.appliesToSurfaces
    }
  });

  return { profile, receipt };
}

export function recordSeatProfileEvent(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  profileId: UUID;
  eventType: SeatProfileEventType;
  summary: string;
  body?: string;
  sourceReceiptIds?: UUID[];
}): { event: SeatProfileEvolutionEvent; receipt: ToolCallReceipt } {
  requireCrewPermission({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    permission: "write",
    action: "Recording seat profile events"
  });

  const profile = input.dataset.seatProfiles.find((item) => item.id === input.profileId);
  // A profile the snapshot holds must be one this call may read: same workspace, and global or of
  // the call's project (the rule the list/read functions apply). Another workspace's profile and
  // an out-of-scope one get the same sentence, which names no id, and nothing is written — no
  // event, no receipt, no owner copied from the row. An id the snapshot does NOT hold is still
  // written: seat profiles are a windowed read on the Supabase backend, so absence here is not
  // proof of absence there, and this function cannot tell the two kinds of snapshot apart.
  if (profile && !inScope(profile, input.workspaceId, input.projectId)) {
    throw new Error(SEAT_PROFILE_EVENT_SCOPE_REFUSAL);
  }
  const member = profile
    ? input.dataset.members.find((item) => item.id === profile.memberId && item.workspaceId === input.workspaceId)
    : undefined;
  const event: SeatProfileEvolutionEvent = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    ownerId: profile?.ownerId ?? member?.userId ?? input.actorId,
    profileId: input.profileId,
    actorId: input.actorId,
    eventType: input.eventType,
    summary: input.summary,
    body: input.body,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    createdAt: new Date().toISOString()
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_record_seat_profile_event",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(event),
    input: {
      profileId: input.profileId,
      eventType: input.eventType,
      summary: input.summary,
      sourceReceiptIds: input.sourceReceiptIds ?? []
    }
  });

  return { event, receipt };
}

export function bindAgentToSeat(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  seatProfileId: UUID;
  /** Optional confirmation only — see `resolveCrewAuthorizer`. */
  boundBy?: UUID;
  sessionId?: UUID;
  expiresAt?: string;
  metadata?: Record<string, unknown>;
}): { registration: AgentRegistration; receipt: ToolCallReceipt } {
  const actor = input.dataset.actors.find(
    (item) => item.workspaceId === input.workspaceId && item.id === input.actorId
  );
  if (!actor) {
    throw new Error(`Unknown actor for workspace: ${input.actorId}`);
  }
  requireCrewPermission({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    permission: "write",
    action: "Binding agents to seats"
  });
  const boundBy = resolveCrewAuthorizer({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    claimed: input.boundBy,
    field: "--boundBy / boundBy",
    action: "Binding agents to seats"
  });

  const profile = input.dataset.seatProfiles.find((item) => item.id === input.seatProfileId);
  if (!profile) {
    throw new Error(`Unknown seat profile: ${input.seatProfileId}`);
  }
  if (profile.workspaceId !== input.workspaceId) {
    throw new Error(`Seat profile belongs to a different workspace: ${input.seatProfileId}`);
  }
  if (!inScope(profile, input.workspaceId, input.projectId)) {
    throw new Error(`Seat profile project scope does not match registration scope.`);
  }
  // Expiry is checked with Date.parse(...) <= now: an unparseable value never compares true, so a
  // registration bound with it would stay active forever.
  if (input.expiresAt !== undefined && !isIsoInstant(input.expiresAt)) {
    throw new Error(`Agent registration expiresAt must be an ISO-8601 timestamp with a zone; got ${JSON.stringify(input.expiresAt)}.`);
  }
  const now = new Date();
  if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= now.getTime()) {
    throw new Error(`Agent registration expiresAt must be later than its binding time.`);
  }
  const duplicate = input.dataset.agentRegistrations.find(
    (reg) =>
      reg.workspaceId === input.workspaceId &&
      inScope(reg, input.workspaceId, input.projectId) &&
      reg.actorId === actor.id &&
      reg.status === "active" &&
      (!reg.expiresAt || Date.parse(reg.expiresAt) > now.getTime()) &&
      (reg.sessionId ?? "") === (input.sessionId ?? "")
  );
  if (duplicate) {
    throw new Error(
      `Active agent registration already exists for actor ${actor.id} and session ${input.sessionId ?? "sessionless"}: ${duplicate.id}`
    );
  }

  const registration: AgentRegistration = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    actorId: actor.id,
    seatProfileId: profile.id,
    ownerId: profile.ownerId,
    sessionId: input.sessionId,
    boundBy,
    boundAt: now.toISOString(),
    expiresAt: input.expiresAt,
    status: "active",
    sourceReceiptIds: [],
    metadata: input.metadata
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_bind_agent_to_seat",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(registration),
    input: {
      actorId: actor.id,
      seatProfileId: profile.id,
      sessionId: input.sessionId,
      boundBy
    }
  });

  return { registration, receipt };
}

export function revokeAgentRegistration(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  registrationId: UUID;
  actorId: UUID;
  /** Optional confirmation only — see `resolveCrewAuthorizer`. */
  revokedBy?: UUID;
  reason?: string;
}): { registration: AgentRegistration; receipt: ToolCallReceipt } {
  requireCrewPermission({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    permission: "write",
    action: "Revoking agent registrations"
  });
  const revokedBy = resolveCrewAuthorizer({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    claimed: input.revokedBy,
    field: "--boundBy / revokedBy",
    action: "Revoking agent registrations"
  });

  const existing = input.dataset.agentRegistrations.find(
    (item) => item.workspaceId === input.workspaceId && item.id === input.registrationId
  );
  if (!existing) {
    throw new Error(`Unknown agent registration: ${input.registrationId}`);
  }

  const now = new Date().toISOString();
  const updated: AgentRegistration = {
    ...existing,
    status: "revoked",
    revokedAt: now,
    revokedBy
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: existing.projectId,
    actorId: input.actorId,
    sessionId: existing.sessionId,
    toolName: "hub_revoke_agent_registration",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(updated),
    input: {
      registrationId: existing.id,
      revokedBy,
      reason: input.reason
    }
  });

  return { registration: updated, receipt };
}

export function buildContextStack(input: {
  workspace?: Workspace;
  project?: Project;
  actor?: HubActor;
  surface: AgentSurface;
  task?: string;
  operator: SeatProfileContext;
  soul: SoulContext;
}): ContextStack {
  const workspaceLayer: ContextStackLayer = {
    kind: "workspace",
    label: input.workspace?.name ?? "Workspace",
    detail: input.workspace ? `slug: ${input.workspace.slug}` : undefined,
    sourceId: input.workspace?.id,
    enabled: Boolean(input.workspace)
  };

  const projectLayer: ContextStackLayer = {
    kind: "project",
    label: input.project?.name ?? "No project",
    detail: input.project ? `slug: ${input.project.slug}` : "Global scope",
    sourceId: input.project?.id,
    enabled: Boolean(input.project)
  };

  const seatLayer: ContextStackLayer = {
    kind: "seat-profile",
    label: input.operator.profile?.preferredName ?? "No crew binding",
    detail: input.operator.profile?.roleSummary ?? (input.operator.profile ? undefined : "Agent operates without a bound seat profile."),
    sourceId: input.operator.profile?.id,
    enabled: Boolean(input.operator.profile && input.operator.injection.enabled)
  };

  const soulLayer: ContextStackLayer = {
    kind: "soul",
    label: input.soul.profile?.name ?? "No soul",
    detail: input.soul.profile?.summary,
    sourceId: input.soul.profile?.id,
    enabled: Boolean(input.soul.profile && input.soul.injection.enabled)
  };

  const surfaceLayer: ContextStackLayer = {
    kind: "surface",
    label: input.actor?.label ?? input.surface,
    detail: input.actor ? `${input.actor.surface} · ${input.actor.connectionMode}` : input.surface,
    sourceId: input.actor?.id,
    enabled: true
  };

  const taskLayer: ContextStackLayer = {
    kind: "task",
    label: input.task ?? "No active task",
    enabled: Boolean(input.task)
  };

  const layers = [workspaceLayer, projectLayer, seatLayer, soulLayer, surfaceLayer, taskLayer];
  const enabledKinds = layers.filter((layer) => layer.enabled).map((layer) => layer.kind);
  const summary = `Resolution: ${enabledKinds.join(" → ")}`;

  return {
    layers,
    resolutionOrder: contextStackResolutionOrder,
    summary
  };
}

export function describeRegistrationForReceipt(
  registration: AgentRegistration | undefined,
  profile: SeatProfile | undefined,
  actor: HubActor | undefined
): string {
  if (!registration || !profile || !actor) return "no active registration";
  return `${actor.label} operating for ${profile.preferredName} via ${registration.id} (seat ${profile.id})`;
}

export function listAgentRegistrationsForScope(
  dataset: HubDataset,
  workspaceId: UUID,
  projectId?: UUID,
  status: AgentRegistrationStatus | "all" = "active"
): AgentRegistration[] {
  return dataset.agentRegistrations
    .filter((reg) => inScope(reg, workspaceId, projectId))
    .filter((reg) => (status === "all" ? true : reg.status === status))
    .sort((left, right) => Date.parse(right.boundAt) - Date.parse(left.boundAt));
}
