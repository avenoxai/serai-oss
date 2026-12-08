import {
  getDatasetHydrationDiagnostics,
  isAdvisoryScorerReceipt,
  setDatasetHydrationDiagnostics,
  workspaceJevScorerEnabled,
  type HubDataset,
  type HubStore,
  type UUID
} from "@serai/core";
import { buildReceiptAuditResult, ensureReceiptAuditTargetLoaded } from "../receipts-audit.js";
import { handleReceiptsListCommand } from "./scratchpad.js";

export interface ReceiptsCommandInput {
  argv: string[];
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  now: Date;
  /** Used only by the Jev shadow seam, and only when the workspace's consent is on. */
  flush: () => Promise<void>;
  fetch: typeof globalThis.fetch;
  /**
   * Run the shadow draw after the listing is printed instead of before returning it. The CLI passes
   * its post-output queue so the vendor wait (up to JEV_TIMEOUT_MS plus two flushes) never delays
   * the listing; without it the draw is awaited inline.
   */
  deferShadow?: (task: () => Promise<void>) => void;
}

/**
 * The listing without the Jev arm's own bookkeeping (`hub_jev_claim` / `hub_jev_draw`), unless the
 * caller asked for those rows by tool. A workspace that never recorded a draw gets its dataset back
 * untouched, so the off path stays byte-identical; a filtered copy keeps the hydration diagnostics
 * that say whether the receipt window was bounded.
 */
function listingDataset(dataset: HubDataset, flags: Record<string, unknown>): HubDataset {
  if (typeof flags.tool === "string" && flags.tool.includes("hub_jev_")) return dataset;
  if (!dataset.receipts.some((receipt) => isAdvisoryScorerReceipt(receipt))) return dataset;
  const filtered: HubDataset = { ...dataset, receipts: dataset.receipts.filter((receipt) => !isAdvisoryScorerReceipt(receipt)) };
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  if (diagnostics) setDatasetHydrationDiagnostics(filtered, diagnostics);
  return filtered;
}

/**
 * `hub receipts`: build the listing exactly as before (minus the Jev arm's own claim/draw rows,
 * which are bookkeeping, not activity), then — only when this workspace's Jev consent is on in the
 * dataset this process hydrated — record the receipt-notability shadow draw beside it (issue-42
 * proof seam), after the listing is printed when the caller can defer. The returned envelope is the
 * one built before the seam ran; with consent off the substrate module is never even loaded.
 */
export async function handleReceiptsCommand(input: ReceiptsCommandInput): Promise<unknown> {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const exactReceiptTarget = await ensureReceiptAuditTargetLoaded(runtimeStore, flags, { workspaceId, projectId, actorId });
  const dataset = listingDataset(runtimeStore.snapshot(), flags);
  const defaultResult = handleReceiptsListCommand({ argv, flags, runtimeStore: { snapshot: () => dataset }, workspaceId, projectId });
  const envelope = buildReceiptAuditResult({
    argv,
    flags,
    dataset,
    workspaceId,
    projectId,
    defaultReceipts: defaultResult.receipts,
    exactReceiptTarget,
    now: input.now,
    json: flags.json === true
  });
  if (workspaceJevScorerEnabled(runtimeStore.snapshot(), workspaceId)) {
    // Never throws and never changes the envelope: a failure is recorded or reported, not printed.
    // It scores the same filtered listing the user sees, so its own rows never feed its input.
    const shadow = async () => {
      const { recordReceiptListingShadow } = await import("@serai/core/jev");
      await recordReceiptListingShadow({
        store: runtimeStore,
        flush: input.flush,
        fetch: input.fetch,
        workspaceId,
        ...(projectId ? { projectId } : {}),
        actorId,
        receipts: defaultResult.receipts
      });
    };
    if (input.deferShadow) input.deferShadow(shadow);
    else await shadow();
  }
  return envelope;
}
