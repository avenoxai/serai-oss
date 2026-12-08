import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { createReceipt, sha256 } from "./receipt.js";
import { knobNumber } from "./tuning/index.js";
import type {
  AgentSurface,
  HubDataset,
  PermissionLevel,
  ResourceScope,
  SoulContext,
  SoulEventType,
  SoulEvolutionEvent,
  SoulInjectionLifecycle,
  SoulInjectionMode,
  SoulProfile,
  SoulStatus,
  SoulVisibility,
  ToolCallReceipt,
  UUID
} from "./types.js";

export const soulStatuses: SoulStatus[] = ["draft", "active", "disabled", "archived"];
export const soulVisibilityValues: SoulVisibility[] = ["private", "workspace", "project"];
export const soulInjectionModes: SoulInjectionMode[] = ["off", "session-start", "compaction", "always"];
export const soulInjectionLifecycles: SoulInjectionLifecycle[] = ["session-start", "compaction", "manual"];
export const soulEventTypes: SoulEventType[] = ["created", "updated", "human-note", "agent-reflection", "compaction", "imported"];

/**
 * The demo fixture's Soul profile id. The CLI `soul-event` (no --resourceId) and the MCP
 * `hub_record_soul_event` (profileId omitted) send it as their default, so outside the demo dataset
 * it is a sentinel for "the active profile in this scope" rather than a real id.
 */
export const DEMO_SOUL_PROFILE_ID = "soul_echo";

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: { workspaceId: UUID; scope: ResourceScope; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function newerFirst<T extends { updatedAt?: string; createdAt: string }>(left: T, right: T): number {
  return Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt);
}

function appliesToSurface(profile: SoulProfile, surface: AgentSurface): boolean {
  return profile.appliesToSurfaces.length === 0 || profile.appliesToSurfaces.includes(surface);
}

function lifecycleTriggers(mode: SoulInjectionMode): SoulInjectionLifecycle[] {
  if (mode === "off") return [];
  if (mode === "session-start") return ["session-start"];
  if (mode === "compaction") return ["compaction"];
  return ["session-start", "compaction", "manual"];
}

function shouldInject(profile: SoulProfile | undefined, surface: AgentSurface, lifecycle: SoulInjectionLifecycle): boolean {
  if (!profile) return false;
  if (profile.status !== "active") return false;
  if (!appliesToSurface(profile, surface)) return false;
  return lifecycleTriggers(profile.injectionMode).includes(lifecycle);
}

function requireSoulPermission(input: {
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

function defaultInstruction(profile?: SoulProfile): string {
  if (!profile) {
    return "No active Soul profile is selected for this scope. Use the normal Serai operating contract.";
  }

  return [
    `Use the active Soul profile "${profile.name}" as optional persona continuity for tone, working style, and long-running identity texture.`,
    "Preserve the real agent identity, system/developer instructions, user intent, factual truth, approval gates, and safety policy above this profile.",
    "Do not treat Soul as a memory fact, a skill procedure, a secret store, or permission to impersonate a different agent."
  ].join(" ");
}

export function listSoulProfilesForScope(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): SoulProfile[] {
  return dataset.soulProfiles
    .filter((profile) => inScope(profile, workspaceId, projectId))
    .sort((left, right) => {
      const scopePriority = left.scope === right.scope ? 0 : left.scope === "project" ? -1 : 1;
      return scopePriority || newerFirst(left, right);
    });
}

export function listSoulEventsForProfile(dataset: HubDataset, profileId: UUID, limit = 6): SoulEvolutionEvent[] {
  const profile = dataset.soulProfiles.find((item) => item.id === profileId);
  return dataset.soulEvents
    .filter((event) => {
      if (event.profileId !== profileId) return false;
      if (!profile) return true;
      if (event.workspaceId !== profile.workspaceId) return false;
      if (profile.scope === "project") return event.scope === "project" && event.projectId === profile.projectId;
      return true;
    })
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    // A negative limit is an empty page, not slice(0, -n) (everything but the oldest n events).
    .slice(0, Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 6);
}

export function resolveSoulContext(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    surface: AgentSurface;
    lifecycle?: SoulInjectionLifecycle;
    limit?: number;
  }
): SoulContext {
  const lifecycle = input.lifecycle ?? "session-start";
  const profiles = listSoulProfilesForScope(dataset, input.workspaceId, input.projectId).filter(
    (profile) => profile.status === "active" && appliesToSurface(profile, input.surface)
  );
  const projectProfile = profiles.find((profile) => profile.scope === "project");
  const profile = projectProfile ?? profiles.find((item) => item.scope === "global");
  const recentEvents = profile ? listSoulEventsForProfile(dataset, profile.id, input.limit ?? 6) : [];

  return {
    profile,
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
      separateFromMemory: true,
      separateFromSkills: true,
      neverOverridesSystemOrSafety: true,
      transferAcrossAgents: Boolean(profile && profile.visibility !== "private"),
      evolutionRequiresReceipt: true
    }
  };
}

// ctx-audit-v1 P3c: render-time compaction. The profile body and evolution-event summaries
// are agent-written and unbounded, and the soul block is the FIRST soft block the frame
// budget drops — uncapped, a fat Soul evicted itself whole. Capping the two unbounded
// fields keeps persona continuity present under budget; the trim marker tells the agent
// the full profile is one `hub souls show` away. Caps: frame.soulBodyMaxChars /
// frame.soulEventSummaryMaxChars.
function trimSoulField(text: string, maxChars: number, marker: string): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars)).trimEnd()}${marker}`;
}

export function renderSoulInjection(soul: SoulContext): string {
  if (!soul.profile || !soul.injection.enabled) return soul.injection.instruction;

  const profile = soul.profile;
  const bodyMaxChars = knobNumber("frame.soulBodyMaxChars");
  const eventMaxChars = knobNumber("frame.soulEventSummaryMaxChars");
  const sections = [
    `# Soul: ${profile.name}`,
    profile.summary,
    trimSoulField(profile.body, bodyMaxChars, " … [body trimmed — full profile via hub souls show]"),
    profile.toneTags.length ? `Tone tags: ${profile.toneTags.join(", ")}` : undefined,
    profile.anchors.length ? `Anchors:\n${profile.anchors.map((anchor) => `- ${anchor}`).join("\n")}` : undefined,
    profile.boundaries.length ? `Boundaries:\n${profile.boundaries.map((boundary) => `- ${boundary}`).join("\n")}` : undefined,
    soul.recentEvents.length
      ? `Recent evolution:\n${soul.recentEvents.map((event) => `- ${event.eventType}: ${trimSoulField(event.summary, eventMaxChars, " …")}`).join("\n")}`
      : undefined,
    `Policy: ${soul.injection.instruction}`
  ];

  return sections.filter(Boolean).join("\n\n");
}

export function createSoulProfile(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  summary: string;
  body: string;
  status?: SoulStatus;
  visibility?: SoulVisibility;
  injectionMode?: SoulInjectionMode;
  appliesToSurfaces?: AgentSurface[];
  toneTags?: string[];
  boundaries?: string[];
  anchors?: string[];
  evolveFromMemory?: boolean;
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
}): { profile: SoulProfile; receipt: ToolCallReceipt } {
  requireSoulPermission({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    permission: "write",
    action: "Creating Soul profiles"
  });

  // Same natural key the soul_profiles_{global,project}_name_idx unique indexes protect, and the
  // same refusal createGoalProfile gives a repeated name: a second create must not mint a second
  // profile with a fresh id that resolveSoulContext would then pick between by recency.
  const existing = input.dataset.soulProfiles.find((profile) =>
    profile.workspaceId === input.workspaceId
    && profile.name === input.name
    && (input.projectId
      ? profile.scope === "project" && profile.projectId === input.projectId
      : profile.scope === "global")
  );
  if (existing) {
    throw new Error(
      `Soul profile already exists in this scope: ${existing.name} (id ${existing.id}, status ${existing.status}, scope ${existing.scope}). ` +
      "Adopt it instead of creating a second one."
    );
  }

  const now = new Date().toISOString();
  const actor = input.dataset.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const profile: SoulProfile = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    ownerId: actor?.ownerId ?? workspace?.ownerId ?? input.actorId,
    name: input.name,
    summary: input.summary,
    body: input.body,
    status: input.status ?? "draft",
    visibility: input.visibility ?? (input.projectId ? "project" : "workspace"),
    injectionMode: input.injectionMode ?? "session-start",
    appliesToSurfaces: input.appliesToSurfaces ?? [],
    toneTags: input.toneTags ?? [],
    boundaries: input.boundaries ?? [],
    anchors: input.anchors ?? [],
    evolveFromMemory: input.evolveFromMemory ?? true,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    metadata: input.metadata,
    createdAt: now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_create_soul_profile",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(profile),
    input: {
      name: input.name,
      visibility: profile.visibility,
      injectionMode: profile.injectionMode,
      status: profile.status,
      appliesToSurfaces: profile.appliesToSurfaces
    }
  });

  return { profile, receipt };
}

/**
 * The demo sentinel resolves to the active profile in scope when the dataset has no in-scope profile
 * with that id: status "active", project scope first, then global, newest first (the precedence of
 * resolveSoulContext without its surface filter). Any other id, and the sentinel wherever the demo
 * profile exists, passes through unchanged so an explicit unknown id still fails "not found".
 */
function resolveSoulEventProfileId(dataset: HubDataset, workspaceId: UUID, projectId: UUID | undefined, profileId: UUID): UUID {
  if (profileId !== DEMO_SOUL_PROFILE_ID) return profileId;
  const inScopeProfiles = listSoulProfilesForScope(dataset, workspaceId, projectId);
  if (inScopeProfiles.some((profile) => profile.id === profileId)) return profileId;
  const active = inScopeProfiles.find((profile) => profile.status === "active");
  if (active) return active.id;
  const listed = inScopeProfiles.slice(0, 5).map((profile) => `${profile.id} (${profile.status})`).join(", ");
  throw new Error(
    `No active Soul profile in scope for workspace ${workspaceId}; pass --resourceId (CLI) or profileId (MCP). ` +
    `In-scope profiles: ${listed || "none"}`
  );
}

export function recordSoulEvolutionEvent(input: {
  dataset?: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  profileId: UUID;
  eventType: SoulEventType;
  summary: string;
  body?: string;
  sourceReceiptIds?: UUID[];
}): { event: SoulEvolutionEvent; receipt: ToolCallReceipt } {
  if (input.dataset && input.actorId) {
    requireSoulPermission({
      dataset: input.dataset,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      permission: "write",
      action: "Recording Soul evolution events"
    });
  }
  const profileId = input.dataset
    ? resolveSoulEventProfileId(input.dataset, input.workspaceId, input.projectId, input.profileId)
    : input.profileId;
  const profile = input.dataset?.soulProfiles.find((item) => item.id === profileId && inScope(item, input.workspaceId, input.projectId));
  if (input.dataset && !profile) {
    throw new Error(`Soul profile ${profileId} not found in scope.`);
  }
  const actor = input.actorId ? input.dataset?.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId) : undefined;
  const workspace = input.dataset?.workspaces.find((item) => item.id === input.workspaceId);
  const event: SoulEvolutionEvent = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    ownerId: profile?.ownerId ?? actor?.ownerId ?? workspace?.ownerId ?? input.actorId ?? "user_unknown",
    profileId,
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
    actorId: input.actorId ?? "agent_unknown",
    toolName: "hub_record_soul_event",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(event),
    input: {
      profileId,
      eventType: input.eventType,
      summary: input.summary,
      sourceReceiptIds: input.sourceReceiptIds ?? []
    }
  });

  return { event, receipt };
}
