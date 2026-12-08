import { getDatasetHydrationDiagnostics } from "./store/hydration.js";
import type { HubDataset, ReceiptSliceCoverage, ToolCallReceipt, UUID } from "./types.js";

export interface ReceiptSliceScope {
  workspaceId: UUID;
  projectId?: UUID;
}

export interface RetainedReceiptSlice {
  receipts: ToolCallReceipt[];
  coverage: ReceiptSliceCoverage;
}

function receiptIsInScope(receipt: ToolCallReceipt, scope: ReceiptSliceScope): boolean {
  return receipt.workspaceId === scope.workspaceId &&
    (scope.projectId ? !receipt.projectId || receipt.projectId === scope.projectId : !receipt.projectId);
}

function observedReceiptSpan(receipts: readonly ToolCallReceipt[]): ReceiptSliceCoverage["observedSpan"] {
  let oldest = Number.POSITIVE_INFINITY;
  let newest = Number.NEGATIVE_INFINITY;
  for (const receipt of receipts) {
    const startedAt = Date.parse(receipt.startedAt);
    if (!Number.isFinite(startedAt)) continue;
    if (startedAt < oldest) oldest = startedAt;
    if (startedAt > newest) newest = startedAt;
  }
  if (!Number.isFinite(oldest) || !Number.isFinite(newest)) return undefined;
  return {
    from: new Date(oldest).toISOString(),
    to: new Date(newest).toISOString()
  };
}

/**
 * Read the receipt rows retained in a dataset together with the hydration proof for that slice.
 * Datasets without runtime hydration diagnostics (in-memory, JSONL, SQLite, demo) are complete;
 * Supabase snapshots fail closed when their receipt table is windowed, absent, or degraded.
 */
export function retainedReceiptSlice(dataset: HubDataset, scope?: ReceiptSliceScope): RetainedReceiptSlice {
  const receipts = scope ? dataset.receipts.filter((receipt) => receiptIsInScope(receipt, scope)) : dataset.receipts;
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  const receiptTables = diagnostics?.tables.filter((table) =>
    table.collection === "receipts" || table.table === "tool_call_receipts"
  ) ?? [];
  const receiptFacetDegraded = diagnostics?.degradedFacets?.includes("receipts") ?? false;
  const receiptTableAccountedFor = diagnostics === undefined || receiptTables.length > 0;
  const complete = receiptTableAccountedFor && !receiptFacetDegraded && receiptTables.every((table) =>
    table.status === "complete" || table.status === "empty"
  );
  const observedSpan = observedReceiptSpan(receipts);
  return {
    receipts,
    coverage: {
      basis: "retained-records",
      complete,
      ...(observedSpan ? { observedSpan } : {})
    }
  };
}
