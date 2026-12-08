import { demoDataset, buildContextBundle } from "@serai/core";
import { getRequestDbClient } from "../../request-context";
import { ageMin, policy, preview, resolveScope, type Result, type Scope, type ScopeInput } from "./scope";

export type CrewDashboard = {
  source: "demo" | "supabase";
  profiles: Array<{
    id: string;
    preferredName: string;
    handle?: string;
    pronouns?: string;
    roleSummary?: string;
    briefingPreview: string;
    status: string;
    scope: string;
    visibility: string;
    injectionMode: string;
    languages: string[];
    timezone?: string;
    toneTags: string[];
    expertiseTags: string[];
    appliesTo: string[];
    updatedMinAgo: number;
  }>;
  registrations: Array<{
    id: string;
    agentLabel: string;
    seatPreferredName: string;
    seatProfileId: string;
    sessionId?: string;
    status: string;
    boundByLabel: string;
    ageMinAgo: number;
  }>;
  events: Array<{ id: string; type: string; actor: string; profile: string; summary: string; ageMinAgo: number }>;
  stats: Array<{ label: string; value: string; detail: string }>;
  contextStack: Array<{ kind: "workspace" | "project" | "seat-profile" | "soul" | "surface" | "task"; label: string; detail?: string; enabled: boolean }>;
  policy: string[];
};

function demoCrewDashboard(): CrewDashboard {
  const actorById = new Map(demoDataset.actors.map((actor) => [actor.id, actor]));
  const profileById = new Map(demoDataset.seatProfiles.map((profile) => [profile.id, profile]));
  const context = buildContextBundle(demoDataset, {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task: "Operate workspace crew"
  });
  const profiles = demoDataset.seatProfiles.map((profile) => ({
    id: profile.id,
    preferredName: profile.preferredName,
    handle: profile.handle,
    pronouns: profile.pronouns,
    roleSummary: profile.roleSummary,
    briefingPreview: preview(profile.briefing),
    status: profile.status,
    scope: profile.scope,
    visibility: profile.visibility,
    injectionMode: profile.injectionMode,
    languages: profile.languages,
    timezone: profile.timezone,
    toneTags: profile.toneTags,
    expertiseTags: profile.expertiseTags,
    appliesTo: profile.appliesToSurfaces.length ? profile.appliesToSurfaces : ["all"],
    updatedMinAgo: ageMin(profile.updatedAt)
  }));
  const registrations = demoDataset.agentRegistrations.map((registration) => {
    const actor = actorById.get(registration.actorId);
    const profile = profileById.get(registration.seatProfileId);
    return {
      id: registration.id,
      agentLabel: actor?.displayName ?? registration.actorId,
      seatPreferredName: profile?.preferredName ?? registration.seatProfileId,
      seatProfileId: registration.seatProfileId,
      sessionId: registration.sessionId,
      status: registration.status,
      boundByLabel: registration.boundBy,
      ageMinAgo: ageMin(registration.boundAt)
    };
  });
  const events = demoDataset.seatProfileEvents.map((event) => ({
    id: event.id,
    type: event.eventType,
    actor: event.actorId ?? "human",
    profile: profileById.get(event.profileId)?.preferredName ?? event.profileId,
    summary: event.summary,
    ageMinAgo: ageMin(event.createdAt)
  }));
  return {
    source: "demo",
    profiles,
    registrations,
    events,
    stats: [
      { label: "Active seats", value: String(profiles.filter((item) => item.status === "active").length), detail: "Crew profiles operating in this workspace" },
      { label: "Active bindings", value: String(registrations.filter((item) => item.status === "active").length), detail: "Agent registrations currently in force" },
      { label: "Events", value: String(events.length), detail: "Append-only crew evolution trail" },
      { label: "Fallback", value: "Explicit", detail: "Multi-member workspaces require Run As bindings" }
    ],
    contextStack: context.contextStack.layers,
    policy: policy.crew
  };
}

function liveCrewContextStack(scope: Scope, profileCount: number, registrationCount: number): CrewDashboard["contextStack"] {
  return [
    {
      kind: "workspace",
      label: scope.workspaceName,
      detail: scope.workspaceId,
      enabled: true
    },
    {
      kind: "project",
      label: scope.projectName ?? "Global workspace",
      detail: scope.projectId,
      enabled: Boolean(scope.projectId)
    },
    {
      kind: "seat-profile",
      label: `${profileCount} seat profiles`,
      detail: "Tone injection requires explicit Run As binding in multi-member workspaces",
      enabled: profileCount > 0
    },
    {
      kind: "surface",
      label: "web",
      detail: `${registrationCount} active registrations`,
      enabled: true
    }
  ];
}

export async function getCrewDashboard(input: ScopeInput = {}): Promise<Result<CrewDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: demoCrewDashboard() };
  const scope = await resolveScope(db, input);
  if ("error" in scope) return { kind: "error", message: scope.error, status: scope.status };
  const [profiles, registrations, events, actors] = await Promise.all([
    db.client.from("seat_profiles").select("*").eq("workspace_id", scope.workspaceId).order("updated_at", { ascending: false }),
    db.client.from("agent_registrations").select("*").eq("workspace_id", scope.workspaceId).order("bound_at", { ascending: false }),
    db.client.from("seat_profile_events").select("*").eq("workspace_id", scope.workspaceId).order("created_at", { ascending: false }).limit(20),
    db.client.from("agent_identities").select("id, display_name").eq("workspace_id", scope.workspaceId)
  ]);
  const error = profiles.error ?? registrations.error ?? events.error ?? actors.error;
  if (error) return { kind: "error", message: error.message };
  const actorById = new Map(((actors.data ?? []) as Array<{ id: string; display_name: string }>).map((actor) => [actor.id, actor.display_name]));
  const profileRows = (profiles.data ?? []) as Array<Record<string, any>>;
  const profileById = new Map(profileRows.map((profile) => [String(profile.id), profile]));
  const data: CrewDashboard = {
    source: "supabase",
    profiles: profileRows.map((profile) => ({
      id: String(profile.id),
      preferredName: String(profile.preferred_name),
      handle: profile.handle ? String(profile.handle) : undefined,
      pronouns: profile.pronouns ? String(profile.pronouns) : undefined,
      roleSummary: profile.role_summary ? String(profile.role_summary) : undefined,
      briefingPreview: preview(String(profile.briefing ?? "")),
      status: String(profile.status),
      scope: String(profile.scope),
      visibility: String(profile.visibility),
      injectionMode: String(profile.injection_mode),
      languages: (profile.languages ?? []) as string[],
      timezone: profile.timezone ? String(profile.timezone) : undefined,
      toneTags: (profile.tone_tags ?? []) as string[],
      expertiseTags: (profile.expertise_tags ?? []) as string[],
      appliesTo: ((profile.applies_to_surfaces ?? []) as string[]).length ? (profile.applies_to_surfaces as string[]) : ["all"],
      updatedMinAgo: ageMin(String(profile.updated_at))
    })),
    registrations: ((registrations.data ?? []) as Array<Record<string, any>>).map((registration) => {
      const profile = profileById.get(String(registration.seat_profile_id));
      return {
        id: String(registration.id),
        agentLabel: actorById.get(String(registration.actor_id)) ?? String(registration.actor_id),
        seatPreferredName: profile ? String(profile.preferred_name) : String(registration.seat_profile_id),
        seatProfileId: String(registration.seat_profile_id),
        sessionId: registration.session_id ? String(registration.session_id) : undefined,
        status: String(registration.status),
        boundByLabel: String(registration.bound_by),
        ageMinAgo: ageMin(String(registration.bound_at))
      };
    }),
    events: ((events.data ?? []) as Array<Record<string, any>>).map((event) => ({
      id: String(event.id),
      type: String(event.event_type),
      actor: event.actor_id ? (actorById.get(String(event.actor_id)) ?? String(event.actor_id)) : "human",
      profile: profileById.get(String(event.profile_id))?.preferred_name ?? String(event.profile_id),
      summary: String(event.summary),
      ageMinAgo: ageMin(String(event.created_at))
    })),
    stats: [],
    contextStack: liveCrewContextStack(scope, profileRows.length, ((registrations.data ?? []) as unknown[]).length),
    policy: policy.crew
  };
  data.stats = [
    { label: "Active seats", value: String(data.profiles.filter((item) => item.status === "active").length), detail: "Crew profiles operating in this workspace" },
    { label: "Active bindings", value: String(data.registrations.filter((item) => item.status === "active").length), detail: "Agent registrations currently in force" },
    { label: "Events", value: String(data.events.length), detail: "Append-only crew evolution trail" },
    { label: "Fallback", value: "Explicit", detail: "Multi-member workspaces require Run As bindings" }
  ];
  return { kind: "ok", data };
}
