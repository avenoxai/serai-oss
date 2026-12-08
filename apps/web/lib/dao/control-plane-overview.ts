import type { SupabaseClient } from "@supabase/supabase-js";
import type { ToolCallReceipt } from "@serai/core";
import { buildActorIndex, fetchQueuePanels, shortHash, type ActorIndex } from "./control-plane-overview-reads";
import {
  dataStateFromErrorMessage,
  dataStateFromThrown,
  type DataState
} from "../data-state";
import { getRequestDbClient } from "../request-context";
import { resolveWebScope, type ScopeInput } from "../scope-resolver";
import { ageMinutesFloor as ageMin, applyGlobalOrProjectScope, type DataReason } from "./scope-kit";



export type Result<T> =
  | { kind: "demo"; reason: DataReason; data: T; state: DataState }
  | { kind: "ok"; data: T; state: DataState }
  | { kind: "error"; message: string; state: DataState };

export type AgentSessionRow = {
  id: string;
  agentId: string;
  displayName: string;
  surface: string;
  runtimeFamily: string;
  connectionMode: string;
  activity: string;
  isLive: boolean;
  lastSeenMinAgo: number;
};

export type ContextBundleTile = {
  id: "memory" | "docs" | "skills" | "soul" | "tools";
  label: string;
  value: string;
  updatedMinAgo: number;
};

export type ApprovalSummaryRow = {
  id: string;
  workspaceId: string;
  projectId?: string;
  agentId: string;
  agentSurface: string;
  toolName: string;
  riskLevel: "read" | "write" | "external" | "destructive";
  status: "pending" | "approved" | "rejected" | "expired";
  details: string;
  requestedMinAgo: number;
};

export type ReceiptSummaryRow = {
  id: string;
  hash: string;
  actorId: string;
  actorSurface: string;
  toolName: string;
  scope: string;
  status: ToolCallReceipt["status"];
  ageMinAgo: number;
};

export type SkillCandidateSummary = {
  id: string;
  name: string;
  description: string;
  action: string;
  triggerReason: string;
  proposedByDisplayName: string;
  proposedBySurface: string;
  signalCount: number;
  targetSkill: string;
  status: string;
} | null;

export type SkillForgeStat = {
  label: string;
  value: string;
};

export type CheckpointSummaryRow = {
  id: string;
  name: string;
  hash: string;
  status: string;
  versionCount: number;
  ageMinAgo: number;
};

export type VersionStat = {
  label: string;
  value: string;
  detail: string;
};

export type VersionActivityRow = {
  kind: string;
  name: string;
  version: string;
};

export type IntegrationRow = {
  id: string;
  name: string;
  appSlug: string;
  status: "healthy" | "pending" | string;
  caption: string;
  importedToolCount: number;
};

export type ControlPlaneOverview = {
  source: "demo" | "supabase";
  workspaceId: string;
  workspaceName?: string;
  projectId?: string;
  projectName?: string;
  agentSessions: {
    rows: AgentSessionRow[];
    liveCount: number;
    total: number;
  };
  contextBundle: {
    scope: string;
    tiles: ContextBundleTile[];
  };
  approvalQueue: {
    rows: ApprovalSummaryRow[];
    pendingCount: number;
  };
  receiptLedger: {
    rows: ReceiptSummaryRow[];
    total: number;
  };
  skillForge: {
    candidate: SkillCandidateSummary;
    stats: SkillForgeStat[];
  };
  versionControl: {
    stats: VersionStat[];
    checkpoints: CheckpointSummaryRow[];
    activity: VersionActivityRow[];
    latestHash: string;
  };
  integrationRouter: {
    rows: IntegrationRow[];
    allHealthy: boolean;
    lastCheckedMinAgo: number;
  };
};

export type ContextDashboard = Pick<
  ControlPlaneOverview,
  "source" | "workspaceId" | "workspaceName" | "projectId" | "projectName" | "contextBundle"
>;

const ACTIVE_WINDOW_MINUTES = 10;

function presenceFromAgeMin(ageMinAgo: number, explicitStatus?: string | null): boolean {
  if (explicitStatus === "online") return true;
  if (explicitStatus === "offline" || explicitStatus === "idle") return false;
  return ageMinAgo <= ACTIVE_WINDOW_MINUTES;
}

function applyProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "all" });
}

function buildEmptyOverview(workspaceId: string, source: "demo" | "supabase"): ControlPlaneOverview {
  return {
    source,
    workspaceId,
    agentSessions: { rows: [], liveCount: 0, total: 0 },
    contextBundle: {
      scope: "Global + Project",
      tiles: [
        { id: "memory", label: "Memory", value: "0", updatedMinAgo: 0 },
        { id: "docs", label: "Docs", value: "0", updatedMinAgo: 0 },
        { id: "skills", label: "Skills", value: "0", updatedMinAgo: 0 },
        { id: "soul", label: "Soul", value: "None", updatedMinAgo: 0 },
        { id: "tools", label: "Tool Catalog", value: "0", updatedMinAgo: 0 }
      ]
    },
    approvalQueue: { rows: [], pendingCount: 0 },
    receiptLedger: { rows: [], total: 0 },
    skillForge: {
      candidate: null,
      stats: [
        { label: "Review Mode", value: "Active" },
        { label: "Threshold", value: "2" },
        { label: "Policy", value: "Auto" },
        { label: "Curation", value: "Safe" }
      ]
    },
    versionControl: {
      stats: [
        { label: "Tracked Kinds", value: "0", detail: "memories, skills, docs" },
        { label: "Checkpoints", value: "0", detail: "Named rollback points" },
        { label: "Rollback Mode", value: "Restore", detail: "Creates new versions" }
      ],
      checkpoints: [],
      activity: [],
      latestHash: ""
    },
    integrationRouter: { rows: [], allHealthy: false, lastCheckedMinAgo: 0 }
  };
}

type AgentEnrollmentRow = {
  id: string;
  agent_id: string;
  status: string;
  last_used_at?: string | null;
  claimed_at?: string | null;
  agent?:
    | {
        surface?: string | null;
        display_name?: string | null;
        label?: string | null;
        runtime_family?: string | null;
        connection_mode?: string | null;
      }
    | Array<{
        surface?: string | null;
        display_name?: string | null;
        label?: string | null;
        runtime_family?: string | null;
        connection_mode?: string | null;
      }>;
};


type SkillCandidateRow = {
  id: string;
  name: string;
  description: string;
  trigger_reason: string;
  status: string;
  actor_id?: string | null;
  evidence?: Record<string, unknown> | null;
  draft_manifest?: { target?: string; targetSkill?: string } | null;
  source_receipt_ids?: string[] | null;
  created_at?: string | null;
};

type CheckpointRowDb = {
  id: string;
  name: string;
  status: string;
  checkpoint_hash?: string | null;
  created_at?: string | null;
};

type ResourceVersionRow = {
  id: string;
  resource_kind: string;
  resource_name: string;
  version: number;
  created_at?: string | null;
};

type IntegrationRowDb = {
  id: string;
  display_name: string;
  app_slug: string;
  status: string;
  provider: string;
  updated_at?: string | null;
  imported_tool_count?: number | string | null;
};

type ContextTileSummaryRow = {
  tile_id: "memory" | "docs" | "skills" | "soul" | "tools";
  total?: number | string | null;
  soul_name?: string | null;
  latest_at?: string | null;
};



async function fetchAgentSessions(
  client: SupabaseClient,
  workspaceId: string
): Promise<ControlPlaneOverview["agentSessions"]> {
  const result = await client
    .from("agent_enrollments")
    .select(
      "id, agent_id, status, last_used_at, claimed_at, agent:agent_identities(surface, display_name, label, runtime_family, connection_mode)",
      { count: "exact" }
    )
    .eq("claimed_workspace_id", workspaceId)
    .neq("status", "revoked")
    .order("last_used_at", { ascending: false, nullsFirst: false })
    .limit(4);
  if (result.error) throw new Error(`agent sessions: ${result.error.message}`);
  const total = result.count ?? 0;

  const rows = ((result.data ?? []) as AgentEnrollmentRow[]).map((row) => {
    const actor = Array.isArray(row.agent) ? row.agent[0] : row.agent;
    const lastSeen = row.last_used_at ?? row.claimed_at;
    const lastSeenMinAgo = ageMin(lastSeen);
    const isLive = presenceFromAgeMin(lastSeenMinAgo, row.status === "active" ? "online" : null);
    return {
      id: String(row.id),
      agentId: String(row.agent_id),
      displayName: actor?.display_name ?? actor?.label ?? "Agent",
      surface: actor?.surface ?? "cli",
      runtimeFamily: actor?.runtime_family ?? "generic-agent",
      connectionMode: actor?.connection_mode ?? "cli",
      activity: isLive ? "Connected" : row.last_used_at ? "Idle" : "Awaiting first call",
      isLive,
      lastSeenMinAgo
    };
  });
  const liveCount = rows.filter((row) => row.isLive).length;
  return { rows, liveCount, total };
}

async function fetchContextBundleTiles(
  client: SupabaseClient,
  workspaceId: string,
  projectId?: string
): Promise<ControlPlaneOverview["contextBundle"]> {
  const result = await client.rpc("context_bundle_tile_summary", {
    p_workspace_id: workspaceId,
    p_project_id: projectId ?? null
  });
  if (result.error) throw new Error(`context bundle tiles: ${result.error.message}`);

  const rows = (result.data ?? []) as ContextTileSummaryRow[];
  const totals = new Map(rows.map((row) => [row.tile_id, Number(row.total ?? 0)]));
  const soul = rows.find((row) => row.tile_id === "soul");
  const scope = projectId ? "Project + global" : "Workspace + global";

  return {
    scope,
    tiles: [
      { id: "memory", label: "Memory", value: String(totals.get("memory") ?? 0), updatedMinAgo: 0 },
      { id: "docs", label: "Docs", value: String(totals.get("docs") ?? 0), updatedMinAgo: 0 },
      { id: "skills", label: "Skills", value: String(totals.get("skills") ?? 0), updatedMinAgo: 0 },
      {
        id: "soul",
        label: "Soul",
        value: soul?.soul_name ?? "None",
        updatedMinAgo: ageMin(soul?.latest_at ?? null)
      },
      { id: "tools", label: "Tool Catalog", value: String(totals.get("tools") ?? 0), updatedMinAgo: 0 }
    ]
  };
}


async function fetchSkillForge(
  client: SupabaseClient,
  workspaceId: string,
  projectId: string | undefined,
  actorsById: ActorIndex | Promise<ActorIndex>
): Promise<ControlPlaneOverview["skillForge"]> {
  const activeQuery = client
    .from("skill_packages")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("status", "active");
  const candidateCountQuery = client
    .from("skill_candidates")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("status", "candidate");
  const reviewCountQuery = client
    .from("skill_forge_reviews")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId);
  const latestCandidateQuery = client
    .from("skill_candidates")
    .select("id, name, description, trigger_reason, status, actor_id, evidence, draft_manifest, source_receipt_ids, created_at")
    .eq("workspace_id", workspaceId);
  const [totals, latest] = await Promise.all([
    Promise.all([
      applyProjectScope(activeQuery, projectId),
      applyProjectScope(candidateCountQuery, projectId),
      applyProjectScope(reviewCountQuery, projectId)
    ]),
    applyProjectScope(latestCandidateQuery, projectId)
      .order("created_at", { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle()
  ]);
  for (const [label, result] of [
    ["active skill count", totals[0]],
    ["candidate count", totals[1]],
    ["review count", totals[2]]
  ] as const) {
    if (result.error) throw new Error(`skill forge ${label}: ${result.error.message}`);
  }
  const activeSkills = totals[0].count ?? 0;
  const pendingCandidates = totals[1].count ?? 0;
  const reviews = totals[2].count ?? 0;
  if (latest.error) throw new Error(`skill forge latest candidate: ${latest.error.message}`);
  const actorIndex = await actorsById;


  const candidate = latest.data
    ? (() => {
        const row = latest.data as SkillCandidateRow;
        const proposer = actorIndex.get(String(row.actor_id ?? ""));
        const target =
          (row.draft_manifest && (row.draft_manifest.target ?? row.draft_manifest.targetSkill)) ||
          row.name;
        return {
          id: String(row.id),
          name: String(row.name),
          description: String(row.description ?? ""),
          action: row.status === "approved" ? "approved" : "candidate",
          triggerReason: String(row.trigger_reason ?? ""),
          proposedByDisplayName: proposer?.displayName ?? "Agent",
          proposedBySurface: proposer?.surface ?? String(row.actor_id ?? "cli"),
          signalCount: Array.isArray(row.source_receipt_ids) ? row.source_receipt_ids.length : 0,
          targetSkill: String(target ?? row.name),
          status: String(row.status ?? "candidate")
        };
      })()
    : null;

  return {
    candidate,
    stats: [
      { label: "Active Skills", value: String(activeSkills) },
      { label: "Candidates", value: String(pendingCandidates) },
      { label: "Reviews", value: String(reviews) },
      { label: "Curation", value: "Safe" }
    ]
  };
}

async function fetchVersionControl(
  client: SupabaseClient,
  workspaceId: string,
  projectId?: string
): Promise<ControlPlaneOverview["versionControl"]> {
  const versionCountQuery = client
    .from("resource_versions")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId);
  const kindQuery = client
    .from("resource_versions")
    .select("resource_kind")
    .eq("workspace_id", workspaceId);
  const checkpointCountQuery = client
    .from("checkpoints")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId);
  const checkpointQuery = client
    .from("checkpoints")
    .select("id, name, status, checkpoint_hash, created_at")
    .eq("workspace_id", workspaceId);
  const recentVersionQuery = client
    .from("resource_versions")
    .select("id, resource_kind, resource_name, version, created_at")
    .eq("workspace_id", workspaceId);
  const [versionTotal, kindRows, checkpointTotal, checkpointRows, recentRows] = await Promise.all([
    applyProjectScope(versionCountQuery, projectId),
    applyProjectScope(kindQuery, projectId).limit(200),
    applyProjectScope(checkpointCountQuery, projectId),
    applyProjectScope(checkpointQuery, projectId)
      .order("created_at", { ascending: false, nullsFirst: false })
      .limit(3),
    applyProjectScope(recentVersionQuery, projectId)
      .order("created_at", { ascending: false, nullsFirst: false })
      .limit(4)
  ]);
  for (const [label, result] of [
    ["version count", versionTotal],
    ["version kinds", kindRows],
    ["checkpoint count", checkpointTotal],
    ["checkpoints", checkpointRows],
    ["recent activity", recentRows]
  ] as const) {
    if (result.error) throw new Error(`version control ${label}: ${result.error.message}`);
  }

  const trackedKinds = new Set(
    ((kindRows.data ?? []) as Array<{ resource_kind: string }>).map((r) => r.resource_kind)
  );

  const checkpoints = ((checkpointRows.data ?? []) as CheckpointRowDb[]).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    hash: shortHash(row.checkpoint_hash ?? ""),
    status: String(row.status ?? "sealed"),
    versionCount: 0,
    ageMinAgo: ageMin(row.created_at ?? null)
  }));

  const activity = ((recentRows.data ?? []) as ResourceVersionRow[]).map((row) => ({
    kind: String(row.resource_kind),
    name: String(row.resource_name),
    version: `v${row.version}`
  }));

  return {
    stats: [
      {
        label: "Tracked Kinds",
        value: String(trackedKinds.size),
        detail: Array.from(trackedKinds).slice(0, 3).join(", ") || "none yet"
      },
      {
        label: "Checkpoints",
        value: String(checkpointTotal.count ?? 0),
        detail: "Named rollback points"
      },
      {
        label: "Versions",
        value: String(versionTotal.count ?? 0),
        detail: "Total recorded"
      }
    ],
    checkpoints,
    activity,
    latestHash: checkpoints[0]?.hash ?? ""
  };
}

async function fetchIntegrationRouter(
  client: SupabaseClient,
  workspaceId: string,
  projectId?: string
): Promise<ControlPlaneOverview["integrationRouter"]> {
  const result = await client.rpc("integration_router_summary", {
    p_workspace_id: workspaceId,
    p_project_id: projectId ?? null,
    p_limit: 6
  });

  if (result.error) {
    throw new Error(`integration router: ${result.error.message}`);
  }

  const rows: IntegrationRow[] = ((result.data ?? []) as IntegrationRowDb[]).map((row) => ({
    id: String(row.id),
    name: String(row.display_name),
    appSlug: String(row.app_slug),
    status: String(row.status),
    caption: `${row.provider} integration`,
    importedToolCount: Number(row.imported_tool_count ?? 0)
  }));

  const allHealthy = rows.length > 0 && rows.every((row) => row.status === "connected" || row.status === "healthy");
  const lastCheckedMinAgo = ageMin(
    ((result.data ?? []) as IntegrationRowDb[])[0]?.updated_at ?? null
  );
  return { rows, allHealthy, lastCheckedMinAgo };
}


export async function getControlPlaneOverview(input: ScopeInput = {}): Promise<Result<ControlPlaneOverview>> {
  let db;
  try {
    db = await getRequestDbClient();
  } catch (error) {
    const state = dataStateFromThrown(error);
    return { kind: "error", message: state.details ?? state.message, state };
  }
  if (db.kind === "demo") {
    return {
      kind: "demo",
      reason: db.reason,
      data: buildEmptyOverview(input.workspaceId ?? "ws_demo", "demo"),
      state: { kind: "demo", message: "Demo data source." }
    };
  }

  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    return { kind: "error", message: scope.error, state: dataStateFromErrorMessage(scope.error) };
  }

  try {
    const actorIndex = buildActorIndex(db.client, scope.workspaceId);

    const [
      agentSessions,
      contextBundle,
      [approvalQueue, receiptLedger],
      skillForge,
      versionControl,
      integrationRouter
    ] = await Promise.all([
      fetchAgentSessions(db.client, scope.workspaceId),
      fetchContextBundleTiles(db.client, scope.workspaceId, scope.projectId),
      fetchQueuePanels(db.client, scope.workspaceId, scope.projectId, actorIndex),
      fetchSkillForge(db.client, scope.workspaceId, scope.projectId, actorIndex),
      fetchVersionControl(db.client, scope.workspaceId, scope.projectId),
      fetchIntegrationRouter(db.client, scope.workspaceId, scope.projectId)
    ]);

    return {
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: scope.workspaceId,
        workspaceName: scope.workspaceName,
        projectId: scope.projectId,
        projectName: scope.projectName,
        agentSessions,
        contextBundle,
        approvalQueue,
        receiptLedger,
        skillForge,
        versionControl,
        integrationRouter
      },
      state: { kind: "live", message: "Live data loaded." }
    };
  } catch (error) {
    const state = dataStateFromThrown(error);
    return { kind: "error", message: state.details ?? state.message, state };
  }
}

export async function getContextDashboard(input: ScopeInput = {}): Promise<Result<ContextDashboard>> {
  let db;
  try {
    db = await getRequestDbClient();
  } catch (error) {
    const state = dataStateFromThrown(error);
    return { kind: "error", message: state.details ?? state.message, state };
  }
  if (db.kind === "demo") {
    const overview = buildEmptyOverview(input.workspaceId ?? "ws_demo", "demo");
    return {
      kind: "demo",
      reason: db.reason,
      data: {
        source: "demo",
        workspaceId: overview.workspaceId,
        contextBundle: overview.contextBundle
      },
      state: { kind: "demo", message: "Demo data source." }
    };
  }

  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    return { kind: "error", message: scope.error, state: dataStateFromErrorMessage(scope.error) };
  }

  try {
    return {
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: scope.workspaceId,
        workspaceName: scope.workspaceName,
        projectId: scope.projectId,
        projectName: scope.projectName,
        contextBundle: await fetchContextBundleTiles(db.client, scope.workspaceId, scope.projectId)
      },
      state: { kind: "live", message: "Live data loaded." }
    };
  } catch (error) {
    const state = dataStateFromThrown(error);
    return { kind: "error", message: state.details ?? state.message, state };
  }
}

export function emptyOverview(workspaceId = ""): ControlPlaneOverview {
  return buildEmptyOverview(workspaceId, "supabase");
}
