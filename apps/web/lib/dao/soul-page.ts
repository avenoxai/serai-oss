import type { SupabaseClient } from "@supabase/supabase-js";
import { getRequestDbClient } from "../request-context";
import { resolveWebScope, type ScopeInput } from "../scope-resolver";
import { ageMinutesFloor as ageMin, applyGlobalOrProjectScope, type DaoResult } from "./scope-kit";

export type Result<T> = DaoResult<T>;

export type SoulProfileSummary = {
  id: string;
  name: string;
  summary: string;
  status: string;
  scope: string;
  visibility: string;
  injectionMode: string;
  toneTags: string[];
  appliesTo: string[];
  updatedMinAgo: number;
};

export type SoulEventSummary = {
  id: string;
  type: string;
  actor: string;
  summary: string;
  ageMinAgo: number;
};

export type SoulStat = {
  label: string;
  value: string;
  detail: string;
};

export type SoulDashboard = {
  source: "demo" | "supabase";
  workspaceId: string;
  profiles: SoulProfileSummary[];
  events: SoulEventSummary[];
  stats: SoulStat[];
  policy: string[];
};

const SOUL_POLICY = [
  "Soul profiles are optional persona continuity, not authority — agents and humans never inherit permissions from a profile.",
  "Each profile is workspace- or project-scoped; cross-scope injection requires a published share grant.",
  "Evolution events are append-only and reference the receipts that justified the change.",
  "Disabling Soul on a surface drops the profile from the next context bundle without rewriting history."
];

function emptyDashboard(workspaceId: string, source: "demo" | "supabase"): SoulDashboard {
  return {
    source,
    workspaceId,
    profiles: [],
    events: [],
    stats: [
      { label: "Profiles", value: "0", detail: "No persona continuity yet" },
      { label: "Active", value: "0", detail: "Currently injected" },
      { label: "Events", value: "0", detail: "Evolution events recorded" },
      { label: "Policy", value: "Optional", detail: "Off by default" }
    ],
    policy: SOUL_POLICY
  };
}

type SoulProfileRow = {
  id: string;
  name: string;
  summary: string;
  status: string;
  scope: string;
  visibility: string;
  injection_mode: string;
  tone_tags?: string[] | null;
  applies_to_surfaces?: string[] | null;
  updated_at?: string | null;
};

type SoulEventRow = {
  id: string;
  event_type: string;
  summary: string;
  actor_id?: string | null;
  created_at?: string | null;
  agent_identities?:
    | { display_name?: string | null }
    | Array<{ display_name?: string | null }>;
};

type QueryOutcome<T> = { data: T; error: null } | { data: null; error: { cause: unknown } };

const SOUL_DASHBOARD_LOAD_ERROR = "Could not load the Soul dashboard.";

function applySoulProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" });
}

async function fetchProfiles(client: SupabaseClient, workspaceId: string, projectId?: string): Promise<QueryOutcome<SoulProfileSummary[]>> {
  const query = client
    .from("soul_profiles")
    .select("id, name, summary, status, scope, visibility, injection_mode, tone_tags, applies_to_surfaces, updated_at")
    .eq("workspace_id", workspaceId);
  const result = await applySoulProjectScope(query, projectId)
    .order("updated_at", { ascending: false, nullsFirst: false })
    .limit(20);
  if (result.error) return { data: null, error: { cause: result.error } };
  return { data: ((result.data ?? []) as SoulProfileRow[]).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    summary: String(row.summary ?? ""),
    status: String(row.status),
    scope: String(row.scope),
    visibility: String(row.visibility),
    injectionMode: String(row.injection_mode),
    toneTags: Array.isArray(row.tone_tags) ? row.tone_tags : [],
    appliesTo: Array.isArray(row.applies_to_surfaces) ? row.applies_to_surfaces : [],
    updatedMinAgo: ageMin(row.updated_at ?? null)
  })), error: null };
}

async function fetchEvents(client: SupabaseClient, workspaceId: string, projectId?: string): Promise<QueryOutcome<SoulEventSummary[]>> {
  const query = client
    .from("soul_events")
    .select("id, event_type, summary, actor_id, created_at, agent_identities(display_name)")
    .eq("workspace_id", workspaceId);
  const result = await applySoulProjectScope(query, projectId)
    .order("created_at", { ascending: false, nullsFirst: false })
    .limit(8);
  if (result.error) return { data: null, error: { cause: result.error } };
  return { data: ((result.data ?? []) as SoulEventRow[]).map((row) => {
    const actor = Array.isArray(row.agent_identities) ? row.agent_identities[0] : row.agent_identities;
    return {
      id: String(row.id),
      type: String(row.event_type),
      actor: actor?.display_name ?? "Owner",
      summary: String(row.summary ?? ""),
      ageMinAgo: ageMin(row.created_at ?? null)
    };
  }), error: null };
}

async function fetchStats(client: SupabaseClient, workspaceId: string, projectId?: string) {
  const profileCountQuery = client.from("soul_profiles")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId);
  const activeCountQuery = client
    .from("soul_profiles")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("status", "active");
  const eventCountQuery = client.from("soul_events")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId);
  const [profileTotal, activeTotal, eventTotal] = await Promise.all([
    applySoulProjectScope(profileCountQuery, projectId),
    applySoulProjectScope(activeCountQuery, projectId),
    applySoulProjectScope(eventCountQuery, projectId)
  ]);
  const error = profileTotal.error ?? activeTotal.error ?? eventTotal.error;
  if (error) return { data: null, error: { cause: error } };
  return { data: {
    profiles: profileTotal.count ?? 0,
    active: activeTotal.count ?? 0,
    events: eventTotal.count ?? 0
  }, error: null };
}

export async function getSoulDashboard(input: ScopeInput = {}): Promise<Result<SoulDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return {
      kind: "demo",
      reason: db.reason,
      data: emptyDashboard(input.workspaceId ?? "ws_demo", "demo")
    };
  }
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    if (scope.error === "Authentication required.") {
      return { kind: "ok", data: emptyDashboard("", "supabase") };
    }
    return { kind: "error", message: scope.error };
  }

  const [profiles, events, counts] = await Promise.all([
    fetchProfiles(db.client, scope.workspaceId, scope.projectId),
    fetchEvents(db.client, scope.workspaceId, scope.projectId),
    fetchStats(db.client, scope.workspaceId, scope.projectId)
  ]);

  if (profiles.error !== null) return { kind: "error", message: SOUL_DASHBOARD_LOAD_ERROR };
  if (events.error !== null) return { kind: "error", message: SOUL_DASHBOARD_LOAD_ERROR };
  if (counts.error !== null) return { kind: "error", message: SOUL_DASHBOARD_LOAD_ERROR };

  return {
    kind: "ok",
    data: {
      source: "supabase",
      workspaceId: scope.workspaceId,
      profiles: profiles.data,
      events: events.data,
      stats: [
        { label: "Profiles", value: String(counts.data.profiles), detail: counts.data.profiles === 0 ? "No persona continuity yet" : "Workspace total" },
        { label: "Active", value: String(counts.data.active), detail: "Currently injectable" },
        { label: "Events", value: String(counts.data.events), detail: "Evolution events recorded" },
        { label: "Policy", value: "Optional", detail: "Off by default" }
      ],
      policy: SOUL_POLICY
    }
  };
}
