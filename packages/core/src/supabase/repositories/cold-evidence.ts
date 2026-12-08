import {
  COLD_EVIDENCE_LEDGER_TOOLS,
  COLD_EVIDENCE_MAX_LEDGER_LIMIT,
  type ColdTierManifestLedgerInput,
  type ColdTierManifestLedgerPage
} from "../../data-lifecycle/cold-evidence.js";
import type { SupabaseStoreContext } from "../context.js";
import type { DbRecord } from "../row-mappers.js";
import { mapReceiptRow } from "./receipts.js";

/**
 * Cold control receipts outlive the ordinary receipt hydration window. Read their exact scope,
 * never an unscoped user-supplied receipt id. This does not hydrate, append, or flush anything.
 * One bounded response plus its exact count makes server-side clipping visible; it is not a
 * claim that the matching SQL scan is index bounded, or that an object still exists in Storage.
 */
export async function readColdTierManifestReceipts(
  ctx: SupabaseStoreContext,
  input: ColdTierManifestLedgerInput
): Promise<ColdTierManifestLedgerPage> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > COLD_EVIDENCE_MAX_LEDGER_LIMIT) {
    throw new RangeError(`Cold evidence ledger limit must be between 1 and ${COLD_EVIDENCE_MAX_LEDGER_LIMIT}.`);
  }
  const workspaceId = ctx.resolveAlias(input.workspaceId);
  const projectId = input.projectId ? ctx.resolveAlias(input.projectId) : undefined;
  ctx.recordStoreRead("tool_call_receipts", "select");
  let query = ctx.client.from("tool_call_receipts")
    .select("id,workspace_id,project_id,actor_id,tool_name,risk,input_hash,output_hash,status,sequence,metadata,started_at,completed_at,receipt_hash,previous_receipt_hash", { count: "exact" })
    .eq("workspace_id", workspaceId)
    .in("tool_name", [...COLD_EVIDENCE_LEDGER_TOOLS])
    .in("status", ["executed", "failed"]);
  query = projectId ? query.eq("project_id", projectId) : query.is("project_id", null);
  if (input.manifestId) query = query.eq("metadata->coldTierManifest->>id", ctx.resolveAlias(input.manifestId));
  if (input.receiptId) query = query.contains("metadata", {
    coldTierManifest: { sourceReceiptIds: [ctx.resolveAlias(input.receiptId)] }
  });
  const result = await ctx.withActiveRefreshAbortSignal(query
    .order("completed_at", { ascending: false, nullsFirst: false })
    .order("sequence", { ascending: false, nullsFirst: false })
    .order("id", { ascending: false })
    .limit(input.limit));
  if (result.error) throw new Error("Scoped cold evidence ledger read failed.");
  if (!Array.isArray(result.data)) throw new Error("Scoped cold evidence ledger returned malformed rows.");
  const receipts = (result.data as DbRecord[]).map(mapReceiptRow);
  // Defense in depth for a service-role read: an invalid provider response never widens scope.
  if (receipts.some((receipt) => receipt.workspaceId !== workspaceId || (receipt.projectId ?? "") !== (projectId ?? ""))) {
    throw new Error("Scoped cold evidence ledger returned a row outside the requested scope.");
  }
  const totalCount = Number.isSafeInteger(result.count) && Number(result.count) >= 0 ? Number(result.count) : undefined;
  return {
    receipts,
    coverage: totalCount === undefined || totalCount < receipts.length ? "unknown"
      : totalCount > receipts.length ? "truncated" : "complete",
    totalCount
  };
}
