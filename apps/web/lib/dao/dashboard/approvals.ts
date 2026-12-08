import {
  gateApprovalLifetimeMarker,
  hasGovernancePrivilege,
  isHostExecutionTicketApproval,
  resolveResourceViewer,
  type HubDataset
} from "@serai/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authorizeWebViewer } from "../../actor-auth";
import { getRequestDbClient } from "../../request-context";
import { getRuntimeStore, loadRuntimeStoreSnapshot } from "../../runtime-store";
import { seedDataset } from "../../runtime-dataset";
import {
  approvalRow,
  boundApprovalDisplayMetadata,
  inspectionFromMetadata,
  isRecord,
  type ApprovalDashboard,
  type ApprovalDashboardRow
} from "./approval-rows";
import {
  ageMin,
  applyDashboardProjectScope,
  resolveScope,
  type Result,
  type Scope,
  type ScopeInput
} from "./scope";

export type { ApprovalDashboard, ApprovalDashboardRow } from "./approval-rows";

type ApprovalDashboardInput = ScopeInput & {
  includeHistory?: boolean;
};

function loadDemoRuntimeDataset(): HubDataset {
  const store = getRuntimeStore(seedDataset());
  return store.snapshot();
}

function demoApprovalDashboard(input: ApprovalDashboardInput = {}): ApprovalDashboard {
  const dataset = loadDemoRuntimeDataset();
  const workspaceId = input.workspaceId ?? dataset.workspaces[0]?.id ?? "ws_demo";
  const viewer = resolveResourceViewer(dataset, workspaceId, "agent_codex");
  const actorById = new Map(dataset.actors.map((actor) => [actor.id, actor]));
  const receiptById = new Map(dataset.receipts.map((receipt) => [receipt.id, receipt]));
  const approvals = dataset.approvals.filter((approval) =>
    !isHostExecutionTicketApproval(approval) &&
    (!input.projectId || !approval.projectId || approval.projectId === input.projectId)
  );
  const rows = approvals.map((approval) => approvalRow(
    approval,
    actorById.get(approval.actorId)?.displayName ?? approval.actorId,
    approval.requestReceiptId ? receiptById.get(approval.requestReceiptId) : undefined
  ));
  const pendingApprovals = rows.filter((approval) => approval.status === "pending");
  const historyApprovals = input.includeHistory === false
    ? []
    : rows
        .filter((approval) => approval.status !== "pending")
        .sort((left, right) => right.requestedAt.localeCompare(left.requestedAt))
        .slice(0, APPROVALS_DASHBOARD_LIMIT);
  return {
    source: "demo",
    viewerCanDecide: hasGovernancePrivilege(viewer.role),
    approvals: [...pendingApprovals, ...historyApprovals],
    pendingApprovals,
    historyApprovals,
    historyLimit: APPROVALS_DASHBOARD_LIMIT
  };
}

// approval_requests is append-only: never select("*"). Pending gates are operational
// state and must be fully paged; only terminal history receives the bounded window.
const APPROVAL_DASHBOARD_COLUMNS =
  "id, workspace_id, project_id, actor_id, tool_name, risk, status, surface, session_id, run_id, reason, decision_note, request_hash, input_hash, policy_decision_event_id, expires_at, requested_at, decided_by, decided_at, decision_reason, request_receipt_id, decision_receipt_id, consumed_receipt_id, metadata";
const APPROVALS_DASHBOARD_LIMIT = 200;
const APPROVALS_PENDING_PAGE_SIZE = 1000;
const APPROVAL_TERMINAL_STATUSES = ["approved", "rejected", "expired"];

type ApprovalPageResult = {
  data: unknown[] | null;
  error: { message: string } | null;
};

type ApprovalPageQuery = {
  range?: (from: number, to: number) => PromiseLike<ApprovalPageResult>;
  limit: (limit: number) => PromiseLike<ApprovalPageResult>;
};

function approvalDashboardQuery(client: SupabaseClient, scope: Scope) {
  const query = client
    .from("approval_requests")
    .select(APPROVAL_DASHBOARD_COLUMNS)
    .eq("workspace_id", scope.workspaceId)
    .is("metadata->hostExecutionTicket", null);
  return applyDashboardProjectScope(query, scope.projectId);
}

async function getAllPendingApprovalRows(client: SupabaseClient, scope: Scope): Promise<ApprovalPageResult> {
  const rows: unknown[] = [];
  let from = 0;
  while (true) {
    const query = approvalDashboardQuery(client, scope)
      .eq("status", "pending")
      .order("requested_at", { ascending: true })
      .order("id", { ascending: true }) as unknown as ApprovalPageQuery;
    const supportsRange = typeof query.range === "function";
    const page = await (supportsRange
      ? query.range!(from, from + APPROVALS_PENDING_PAGE_SIZE - 1)
      : query.limit(APPROVALS_PENDING_PAGE_SIZE));
    if (page.error) return { data: rows, error: page.error };
    const pageRows = page.data ?? [];
    rows.push(...pageRows);
    if (!supportsRange || pageRows.length < APPROVALS_PENDING_PAGE_SIZE) {
      return { data: rows, error: null };
    }
    from += pageRows.length;
  }
}

export async function getApprovalsDashboard(input: ApprovalDashboardInput = {}): Promise<Result<ApprovalDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: demoApprovalDashboard(input) };
  const scope = await resolveScope(db, input);
  if ("error" in scope) return { kind: "error", message: scope.error, status: scope.status };
  // The dashboard queries below use getRequestDbClient's anon-key, cookie-bound client, so
  // membership-predicated Supabase RLS is the primary row-level boundary. Keep this explicit
  // viewer-membership check as defense-in-depth before any approval row is read; non-members
  // fail closed with WebAuthError(403).
  const authStore = await loadRuntimeStoreSnapshot(
    { workspaceId: scope.workspaceId, projectId: scope.projectId },
    { sections: ["kernel"] }
  );
  const { viewer } = await authorizeWebViewer(db, authStore.snapshot(), {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId
  });
  const viewerCanDecide = hasGovernancePrivilege(viewer.role);
  const terminalApprovals = input.includeHistory === false
    ? Promise.resolve({ data: [], error: null })
    : approvalDashboardQuery(db.client, scope)
        .in("status", APPROVAL_TERMINAL_STATUSES)
        .order("requested_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(APPROVALS_DASHBOARD_LIMIT);
  const [pending, history, actors] = await Promise.all([
    getAllPendingApprovalRows(db.client, scope),
    terminalApprovals,
    db.client.from("agent_identities").select("id, display_name").eq("workspace_id", scope.workspaceId)
  ]);
  const error = pending.error ?? history.error ?? actors.error;
  if (error) return { kind: "error", message: error.message };
  const actorById = new Map(((actors.data ?? []) as Array<{ id: string; display_name: string }>).map((actor) => [actor.id, actor.display_name]));
  const mapApproval = (approval: Record<string, unknown>): ApprovalDashboardRow => {
    const actorId = String(approval.actor_id ?? "");
    const metadata = isRecord(approval.metadata) ? approval.metadata : undefined;
    const inspection = inspectionFromMetadata(metadata);
    return {
      id: String(approval.id ?? ""),
      workspaceId: String(approval.workspace_id ?? scope.workspaceId),
      projectId: approval.project_id ? String(approval.project_id) : undefined,
      actorId,
      toolName: String(approval.tool_name ?? "unknown"),
      agentDisplayName: actorById.get(actorId) ?? actorId,
      riskLevel: String(approval.risk ?? "read") as ApprovalDashboardRow["riskLevel"],
      status: String(approval.status ?? "pending"),
      surface: approval.surface ? String(approval.surface) : undefined,
      sessionId: approval.session_id ? String(approval.session_id) : undefined,
      runId: approval.run_id ? String(approval.run_id) : undefined,
      reason: String(approval.reason ?? ""),
      details: approval.decision_note ? String(approval.decision_note) : undefined,
      requestHash: approval.request_hash ? String(approval.request_hash) : undefined,
      inputHash: approval.input_hash ? String(approval.input_hash) : undefined,
      metadata: boundApprovalDisplayMetadata({ toolName: String(approval.tool_name ?? "unknown"), inputHash: approval.input_hash ? String(approval.input_hash) : undefined, metadata: isRecord(metadata) ? metadata : undefined }),
      lifetime: gateApprovalLifetimeMarker({ metadata }),
      policyDecisionEventId: approval.policy_decision_event_id ? String(approval.policy_decision_event_id) : undefined,
      policyReason: approval.policy_decision_event_id ? "Cedar policy decision recorded before the approval gate." : undefined,
      expiresAt: approval.expires_at ? String(approval.expires_at) : undefined,
      requestedAt: String(approval.requested_at ?? ""),
      decidedBy: approval.decided_by ? String(approval.decided_by) : undefined,
      decidedAt: approval.decided_at ? String(approval.decided_at) : undefined,
      decisionReason: approval.decision_reason ? String(approval.decision_reason) : undefined,
      requestReceiptId: approval.request_receipt_id ? String(approval.request_receipt_id) : undefined,
      decisionReceiptId: approval.decision_receipt_id ? String(approval.decision_receipt_id) : undefined,
      consumedReceiptId: approval.consumed_receipt_id ? String(approval.consumed_receipt_id) : undefined,
      ...inspection,
      requestedMinAgo: ageMin(String(approval.requested_at ?? ""))
    };
  };
  const visibleApprovalRows = (rows: unknown[]) => (rows as Array<Record<string, unknown>>)
    .filter((approval) => !isHostExecutionTicketApproval({
      metadata: isRecord(approval.metadata) ? approval.metadata : undefined
    }));
  const pendingApprovals = visibleApprovalRows(pending.data ?? [])
    .filter((approval) => approval.status === "pending")
    .map(mapApproval);
  const historyApprovals = visibleApprovalRows(history.data ?? [])
    .filter((approval) => APPROVAL_TERMINAL_STATUSES.includes(String(approval.status)))
    .map(mapApproval);
  return {
    kind: "ok",
    data: {
      source: "supabase",
      viewerCanDecide,
      approvals: [...pendingApprovals, ...historyApprovals],
      pendingApprovals,
      historyApprovals,
      historyLimit: APPROVALS_DASHBOARD_LIMIT
    }
  };
}
