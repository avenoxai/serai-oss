import {
  demoDataset,
  computeLifecycleHealth,
  computeHubHealth,
  type HubHealthProjection,
  type LifecycleHealthProjection,
  type ToolCallReceipt
} from "@serai/core";
import { authorizeWebViewer } from "../../actor-auth";
import { getRequestDbClient } from "../../request-context";
import { loadRuntimeStoreSnapshot } from "../../runtime-store";
import { coerceReceiptStatus } from "../scope-kit";
import { ageMin, applyDashboardProjectScope, resolveScope, type Result, type ScopeInput } from "./scope";

export type ReceiptDashboard = {
  source: "demo" | "supabase";
  receipts: Array<{
    id: string;
    hash: string;
    actorId: string;
    actorDisplayName: string;
    actorSurface: string;
    toolName: string;
    scope: string;
    status: ToolCallReceipt["status"];
    ageMinAgo: number;
  }>;
  total: number;
};

export type HealthDashboard = HubHealthProjection & {
  source: "demo" | "supabase";
};

export type LifecycleDashboard = LifecycleHealthProjection & {
  source: "demo" | "supabase";
};

function demoReceiptDashboard(): ReceiptDashboard {
  const actorById = new Map(demoDataset.actors.map((actor) => [actor.id, actor]));
  const receipts = demoDataset.receipts.map((receipt) => ({
    id: receipt.id,
    hash: receipt.receiptHash ?? receipt.outputHash ?? receipt.inputHash,
    actorId: receipt.actorId,
    actorDisplayName: actorById.get(receipt.actorId)?.displayName ?? receipt.actorId,
    actorSurface: actorById.get(receipt.actorId)?.surface ?? "cli",
    toolName: receipt.toolName,
    scope: receipt.projectId ? `${receipt.workspaceId}/${receipt.projectId}` : receipt.workspaceId,
    status: receipt.status,
    ageMinAgo: ageMin(receipt.startedAt)
  }));
  return { source: "demo", receipts, total: receipts.length };
}

function demoHealthDashboard(): HealthDashboard {
  return {
    source: "demo",
    ...computeHubHealth(demoDataset, { workspaceId: "ws_demo", projectId: "proj_serai" })
  };
}

function demoLifecycleDashboard(): LifecycleDashboard {
  return {
    source: "demo",
    ...computeLifecycleHealth(
      demoDataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" }
    )
  };
}

export async function getReceiptsDashboard(input: ScopeInput = {}): Promise<Result<ReceiptDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: demoReceiptDashboard() };
  const scope = await resolveScope(db, input);
  if ("error" in scope) return { kind: "error", message: scope.error, status: scope.status };
  const query = db.client
    .from("tool_call_receipts")
    .select("id, actor_id, tool_name, scope, status, receipt_hash, input_hash, started_at", { count: "exact" })
    .eq("workspace_id", scope.workspaceId);
  const receiptsQuery = applyDashboardProjectScope(query, scope.projectId);
  const [receipts, actors] = await Promise.all([
    receiptsQuery.order("started_at", { ascending: false }).limit(50),
    db.client.from("agent_identities").select("id, display_name, surface").eq("workspace_id", scope.workspaceId)
  ]);
  const error = receipts.error ?? actors.error;
  if (error) return { kind: "error", message: error.message };
  const actorById = new Map(((actors.data ?? []) as Array<{ id: string; display_name: string; surface: string }>).map((actor) => [actor.id, actor]));
  const rows = ((receipts.data ?? []) as Array<Record<string, string>>).map((receipt) => {
    const actorId = String(receipt.actor_id ?? "");
    const actor = actorById.get(actorId);
    return {
      id: String(receipt.id ?? ""),
      hash: String(receipt.receipt_hash ?? receipt.input_hash ?? ""),
      actorId,
      actorDisplayName: actor?.display_name ?? actorId,
      actorSurface: actor?.surface ?? "cli",
      toolName: String(receipt.tool_name ?? "unknown"),
      scope: String(receipt.scope ?? "global"),
      status: coerceReceiptStatus(receipt.status),
      ageMinAgo: ageMin(String(receipt.started_at ?? ""))
    };
  });
  return { kind: "ok", data: { source: "supabase", receipts: rows, total: receipts.count ?? rows.length } };
}

export async function getHealthDashboard(input: ScopeInput = {}): Promise<Result<HealthDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: demoHealthDashboard() };
  const scope = await resolveScope(db, input);
  if ("error" in scope) return { kind: "error", message: scope.error, status: scope.status };
  // Health reads broadly (hence no sections) but never mutates — the shared read
  // snapshot keeps the most-hit page (command center's health card) from cold-hydrating
  // per request. snapshot() returns the live dataset reference: read-only discipline
  // is what makes sharing this store safe.
  const store = await loadRuntimeStoreSnapshot({ workspaceId: scope.workspaceId, projectId: scope.projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId: scope.workspaceId, projectId: scope.projectId });
  return {
    kind: "ok",
    data: {
      source: "supabase",
      ...computeHubHealth(dataset, { workspaceId: scope.workspaceId, projectId: scope.projectId })
    }
  };
}

export async function getLifecycleDashboard(input: ScopeInput = {}): Promise<Result<LifecycleDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: demoLifecycleDashboard() };
  const scope = await resolveScope(db, input);
  if ("error" in scope) return { kind: "error", message: scope.error, status: scope.status };
  const store = await loadRuntimeStoreSnapshot({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId
  }, {
    sections: ["kernel", "approvals", "receipts", "executionControl", "metrics"]
  });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId
  });
  return {
    kind: "ok",
    data: {
      source: "supabase",
      ...computeLifecycleHealth(dataset, {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId
      })
    }
  };
}
