// Shared overview read paths. The offline database collector calls these same functions.
// Caller identity/scope resolution stays at the authenticated DAO entry point.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApprovalSummaryRow, ControlPlaneOverview } from "./control-plane-overview";
import { ageMinutesFloor as ageMin, applyGlobalOrProjectScope, coerceReceiptStatus } from "./scope-kit";

export type ActorIndex = Map<string, { surface: string; displayName: string }>;

export function shortHash(value: string | null | undefined): string {
  if (!value) return "";
  if (value.length <= 9) return value;
  return `${value.slice(0, 4)}.${value.slice(-4)}`;
}

type ApprovalRow = {
  id: string;
  workspace_id: string;
  project_id?: string | null;
  actor_id: string;
  tool_name: string;
  risk: string;
  status: string;
  reason?: string | null;
  decision_note?: string | null;
  requested_at?: string | null;
};

type ReceiptRow = {
  id: string;
  actor_id: string;
  tool_name: string;
  scope: string;
  status: string;
  receipt_hash?: string | null;
  input_hash?: string | null;
  started_at?: string | null;
};

type AgentIdentitySurfaceRow = {
  id: string;
  surface: string;
  display_name?: string | null;
};

function applyProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "all" });
}

export async function fetchApprovalQueue(
  client: SupabaseClient,
  workspaceId: string,
  projectId: string | undefined,
  actorsById: ActorIndex | Promise<ActorIndex>
): Promise<ControlPlaneOverview["approvalQueue"]> {
  const pendingQuery = client
    .from("approval_requests")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("status", "pending");
  const pendingTotal = await applyProjectScope(pendingQuery, projectId);
  if (pendingTotal.error) throw new Error(`approval queue count: ${pendingTotal.error.message}`);
  const pendingCount = pendingTotal.count ?? 0;

  const rowsQuery = client
    .from("approval_requests")
    .select("id, workspace_id, project_id, actor_id, tool_name, risk, status, reason, decision_note, requested_at")
    .eq("workspace_id", workspaceId)
    .eq("status", "pending");
  const result = await applyProjectScope(rowsQuery, projectId)
    .order("requested_at", { ascending: false, nullsFirst: false })
    .limit(3);

  if (result.error) throw new Error(`approval queue: ${result.error.message}`);
  const actorIndex = await actorsById;


  const rows = ((result.data ?? []) as ApprovalRow[]).map((row) => {
    const actor = actorIndex.get(String(row.actor_id ?? ""));
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      projectId: row.project_id ? String(row.project_id) : undefined,
      agentId: String(row.actor_id ?? ""),
      agentSurface: actor?.surface ?? "cli",
      toolName: String(row.tool_name ?? "unknown"),
      riskLevel: (row.risk ?? "read") as ApprovalSummaryRow["riskLevel"],
      status: (row.status ?? "pending") as ApprovalSummaryRow["status"],
      details: String(row.decision_note ?? row.reason ?? ""),
      requestedMinAgo: ageMin(row.requested_at ?? null)
    };
  });

  return { rows, pendingCount };
}

export async function fetchReceipts(
  client: SupabaseClient,
  workspaceId: string,
  projectId: string | undefined,
  actorsById: ActorIndex | Promise<ActorIndex>
): Promise<ControlPlaneOverview["receiptLedger"]> {
  const receiptQuery = client
    .from("tool_call_receipts")
    .select("id, actor_id, tool_name, scope, status, receipt_hash, input_hash, started_at", { count: "exact" })
    .eq("workspace_id", workspaceId);
  const result = await applyProjectScope(receiptQuery, projectId)
    .order("started_at", { ascending: false, nullsFirst: false })
    .limit(4);

  if (result.error) throw new Error(`receipt ledger: ${result.error.message}`);
  const total = result.count ?? 0;
  const actorIndex = await actorsById;


  const rows = ((result.data ?? []) as ReceiptRow[]).map((row) => {
    const actor = actorIndex.get(String(row.actor_id ?? ""));
    return {
      id: String(row.id),
      hash: shortHash(row.receipt_hash ?? row.input_hash ?? ""),
      actorId: String(row.actor_id ?? ""),
      actorSurface: actor?.surface ?? "cli",
      toolName: String(row.tool_name ?? "unknown"),
      scope: String(row.scope ?? "global"),
      status: coerceReceiptStatus(row.status),
      ageMinAgo: ageMin(row.started_at ?? null)
    };
  });

  return { rows, total };
}

export function fetchQueuePanels(
  client: SupabaseClient,
  workspaceId: string,
  projectId: string | undefined,
  actorsById: ActorIndex | Promise<ActorIndex>
): Promise<[ControlPlaneOverview["approvalQueue"], ControlPlaneOverview["receiptLedger"]]> {
  return Promise.all([
    fetchApprovalQueue(client, workspaceId, projectId, actorsById),
    fetchReceipts(client, workspaceId, projectId, actorsById)
  ]);
}

export async function buildActorIndex(
  client: SupabaseClient,
  workspaceId: string
): Promise<ActorIndex> {
  const result = await client
    .from("agent_identities")
    .select("id, surface, display_name")
    .eq("workspace_id", workspaceId);
  const map: ActorIndex = new Map();
  if (result.error) throw new Error(`actor index: ${result.error.message}`);
  for (const row of (result.data ?? []) as AgentIdentitySurfaceRow[]) {
    map.set(String(row.id), {
      surface: String(row.surface ?? "cli"),
      displayName: String(row.display_name ?? "Agent")
    });
  }
  return map;
}
