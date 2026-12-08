"use client";

import { AlertTriangle } from "lucide-react";
import { useHubSyncStatus } from "@/components/app-shell/hub-sync-status-context";
import type { HubSyncStatus } from "@/lib/sync/use-hub-sync";

/**
 * Honest freshness banner for the approvals queue.
 *
 * The queue is a load-bearing binding surface, so it must never *look* live while riding a
 * dropped channel. Realtime is only trustworthy when the channel is "live": both "unavailable"
 * (no realtime client) and "degraded" (channel errored / timed out / closed — i.e. the exact
 * dropped-channel case) mean the surface is being kept fresh by the 30s poll fallback, not by
 * realtime. In those states we say so plainly.
 */
export const APPROVALS_SYNC_DOWN_MESSAGE =
  "Realtime sync unavailable — queue may be stale; refreshing by poll.";

export function shouldShowApprovalsSyncBanner(status: HubSyncStatus): boolean {
  return status !== "live";
}

export function ApprovalsSyncBanner() {
  const status = useHubSyncStatus();
  if (!shouldShowApprovalsSyncBanner(status)) return null;
  return (
    <div
      role="status"
      className="flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{APPROVALS_SYNC_DOWN_MESSAGE}</span>
    </div>
  );
}
