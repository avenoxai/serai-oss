"use client";

import { useDashboardQuery } from "@/lib/query/hooks";
import type { ApprovalDashboard } from "@/lib/dao/dashboard";
import type { NavBadgeKind } from "@/lib/nav";
import { cn } from "@/lib/utils";
import { useHubScope } from "./hub-scope-context";

/**
 * Live count badges for nav facets. The count is read from the SAME dashboard query the
 * destination page already uses (shared TanStack query key), so there is NO new endpoint and
 * NO second fetch — navigating to the page dedupes onto this cache entry. Under the poll
 * fallback added for `approval_requests`, the `approvals` domain refetches on a bounded 30s
 * interval even if the realtime channel drops, so the badge cannot silently freeze.
 */

/** Pending count for the active scope, mirroring how the page derives its pending queue. */
export function pendingApprovalNavCount(dashboard: ApprovalDashboard | undefined): number {
  if (!dashboard) return 0;
  const pending =
    dashboard.pendingApprovals ?? dashboard.approvals.filter((approval) => approval.status === "pending");
  return pending.length;
}

function CountPill({ count, label }: { count: number; label: string }) {
  return (
    <span
      aria-label={label}
      className={cn(
        "inline-flex min-w-[1.25rem] items-center justify-center rounded-full",
        "bg-amber-500 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white tabular-nums",
        "dark:bg-amber-500/90"
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

function ApprovalsPendingBadge() {
  const scope = useHubScope();
  const query = useDashboardQuery<ApprovalDashboard>("approvals", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });
  const count = pendingApprovalNavCount(query.data?.data);
  if (count <= 0) return null;
  return <CountPill count={count} label={`${count} pending approvals`} />;
}

/** Renders the live count badge for a nav facet that declares one, or nothing. */
export function NavPendingBadge({ kind }: { kind: NavBadgeKind }) {
  if (kind === "approvals-pending") return <ApprovalsPendingBadge />;
  return null;
}
