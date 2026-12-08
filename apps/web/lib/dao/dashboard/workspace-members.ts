import { demoDataset, resolveSeatTemplate } from "@serai/core";
import { getRequestDbClient } from "../../request-context";
import {
  policy,
  resolveScope,
  type DashboardScopeError,
  type LiveDbClient,
  type Result,
  type ScopeInput
} from "./scope";

export type WorkspaceDashboard = {
  source: "demo" | "supabase";
  workspace: { id: string; name: string; slug: string };
  projectId?: string;
  projects: Array<{ id: string; name: string; slug: string }>;
  actors: Array<{ id: string; displayName: string; surface: string; connectionMode: string; path: string; status: string }>;
  members: Array<{ id: string; userId?: string; inviteEmail?: string; role: string; status: string; seatTemplateKey?: string; seatTemplateLabel?: string; createdAt: string }>;
  keyRecords: Array<{ id: string; name: string; scope: string; provider: string; status: string; version: string }>;
  encryptionPolicy: string[];
};

export type MembersDashboard = {
  source: "demo" | "supabase";
  workspaceId: string;
  projectId?: string;
  members: WorkspaceDashboard["members"];
};

function actorPath(connectionMode: string): string {
  if (connectionMode === "mcp") return "MCP";
  if (connectionMode === "hybrid") return "Webhook + CLI";
  return "CLI + Skill";
}

function demoWorkspaceDashboard(): WorkspaceDashboard {
  return {
    source: "demo",
    workspace: demoDataset.workspaces[0]!,
    projectId: "proj_serai",
    projects: demoDataset.projects.map((project) => ({ id: project.id, name: project.name, slug: project.slug })),
    actors: demoDataset.actors.map((actor, index) => ({
      id: actor.id,
      displayName: actor.displayName,
      surface: actor.surface,
      connectionMode: actor.connectionMode,
      path: actorPath(actor.connectionMode),
      status: index < 3 ? "primary" : "ready"
    })),
    members: demoDataset.members.map((member) => ({
      id: member.id,
      userId: member.userId,
      inviteEmail: member.inviteEmail,
      role: member.role,
      status: member.status,
      seatTemplateKey: member.seatTemplateKey,
      seatTemplateLabel: member.seatTemplateKey
        ? resolveSeatTemplate(demoDataset, demoDataset.workspaces[0]!.id, member.seatTemplateKey)?.label
        : undefined,
      createdAt: member.createdAt
    })),
    keyRecords: demoDataset.keyRecords.map((record) => ({
      id: record.id,
      name: record.keyScope,
      scope: record.scope,
      provider: record.provider,
      status: record.status,
      version: `v${record.version}`
    })),
    encryptionPolicy: policy.encryption
  };
}

async function workspaceFromSupabase(
  db: LiveDbClient,
  input: ScopeInput = {}
): Promise<WorkspaceDashboard | DashboardScopeError> {
  const scope = await resolveScope(db, input);
  if ("error" in scope) return scope;
  const client = db.client;
  const [projects, actors, members, keys] = await Promise.all([
    client.from("projects").select("id, slug, name").eq("workspace_id", scope.workspaceId).order("created_at"),
    client.from("agent_identities").select("id, display_name, surface, connection_mode").eq("workspace_id", scope.workspaceId).order("created_at"),
    client.from("workspace_members").select("id, user_id, invite_email, role, status, created_at").eq("workspace_id", scope.workspaceId).order("created_at"),
    client.rpc("list_encryption_key_metadata", { p_workspace_id: scope.workspaceId, p_project_id: scope.projectId ?? null })
  ]);
  const error = projects.error ?? actors.error ?? members.error ?? keys.error;
  if (error) return { error: error.message };
  return {
    source: "supabase",
    workspace: { id: scope.workspaceId, name: scope.workspaceName, slug: scope.workspaceSlug },
    projectId: scope.projectId,
    projects: ((projects.data ?? []) as Array<{ id: string; slug: string; name: string }>).map((project) => ({ id: project.id, slug: project.slug, name: project.name })),
    actors: ((actors.data ?? []) as Array<{ id: string; display_name: string; surface: string; connection_mode: string }>).map((actor, index) => ({
      id: actor.id,
      displayName: actor.display_name,
      surface: actor.surface,
      connectionMode: actor.connection_mode,
      path: actorPath(actor.connection_mode),
      status: index < 3 ? "primary" : "ready"
    })),
    members: ((members.data ?? []) as Array<{ id: string; user_id?: string; invite_email?: string; role: string; status: string; created_at: string }>).map((member) => ({
      id: member.id,
      userId: member.user_id,
      inviteEmail: member.invite_email,
      role: member.role,
      status: member.status,
      createdAt: member.created_at
    })),
    keyRecords: ((keys.data ?? []) as Array<{ id: string; scope: string; key_scope: string; provider: string; status: string; version: number }>).map((key) => ({
      id: key.id,
      name: key.key_scope,
      scope: key.scope,
      provider: key.provider,
      status: key.status,
      version: `v${key.version}`
    })),
    encryptionPolicy: policy.encryption
  };
}

async function membersFromSupabase(
  db: LiveDbClient,
  input: ScopeInput = {}
): Promise<MembersDashboard | DashboardScopeError> {
  const scope = await resolveScope(db, input);
  if ("error" in scope) return scope;
  const members = await db.client
    .from("workspace_members")
    .select("id, user_id, invite_email, role, status, seat_template_key, created_at")
    .eq("workspace_id", scope.workspaceId)
    .order("created_at");
  if (members.error) return { error: members.error.message };
  return {
    source: "supabase",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    members: ((members.data ?? []) as Array<{
      id: string;
      user_id?: string;
      invite_email?: string;
      role: string;
      status: string;
      seat_template_key?: string;
      created_at: string;
    }>).map((member) => ({
      id: member.id,
      userId: member.user_id,
      inviteEmail: member.invite_email,
      role: member.role,
      status: member.status,
      seatTemplateKey: member.seat_template_key,
      createdAt: member.created_at
    }))
  };
}

export async function getWorkspaceDashboard(input: ScopeInput = {}): Promise<Result<WorkspaceDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: demoWorkspaceDashboard() };
  const data = await workspaceFromSupabase(db, input);
  if ("error" in data) return { kind: "error", message: data.error, status: data.status };
  return { kind: "ok", data };
}

export async function getMembersDashboard(input: ScopeInput = {}): Promise<Result<MembersDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    const workspace = demoWorkspaceDashboard();
    return {
      kind: "demo",
      reason: db.reason,
      data: {
        source: workspace.source,
        workspaceId: workspace.workspace.id,
        projectId: workspace.projectId,
        members: workspace.members
      }
    };
  }
  const data = await membersFromSupabase(db, input);
  if ("error" in data) return { kind: "error", message: data.error, status: data.status };
  return {
    kind: "ok",
    data
  };
}
