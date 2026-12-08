"use client";

import { useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useHubScope } from "./hub-scope-context";
import { fetchDashboard } from "@/lib/query/api-client";
import { DASHBOARD_DOMAINS, hubKeys, type DashboardDomain } from "@/lib/query/keys";
import { HUB_QUERY_STALE_TIME_MS } from "@/lib/query/client";

const DASHBOARD_DOMAIN_SET = new Set<string>(DASHBOARD_DOMAINS);

function isPrefetchableHref(href: string): boolean {
  return href.startsWith("/") && !href.startsWith("//") && !href.includes("#");
}

// APP_BASE is "" so a hub href is "/<segment>..."; DASHBOARD_DOMAINS are aligned 1:1 with the
// /api/dashboards/<domain> route segments, so the first path segment IS the dashboard domain
// (when one exists). Exported for unit coverage.
export function hrefToDashboardDomain(href: string): DashboardDomain | null {
  const segment = href.replace(/^\//, "").split(/[/?#]/, 1)[0] ?? "";
  return DASHBOARD_DOMAIN_SET.has(segment) ? (segment as DashboardDomain) : null;
}

/**
 * Hover / focus "intent" prefetch: warm BOTH the Next.js route chunk and the destination's
 * dashboard query, so a subsequent click lands on a React Query cache hit instead of paying the
 * full skeleton-then-fetch waterfall after navigation.
 *
 * Deduped per hook instance (so each href is warmed at most once). The data prefetch respects
 * staleTime (re-hovers are free), is skipped when no workspace is in scope (the query is disabled
 * then anyway), and only fires for hrefs that map to a dashboard domain.
 */
export function useIntentPrefetch() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const scope = useHubScope();
  const prefetched = useRef(new Set<string>());

  return useCallback(
    (href: string) => {
      if (!isPrefetchableHref(href) || prefetched.current.has(href)) return;
      prefetched.current.add(href);
      router.prefetch(href);

      const workspaceId = scope.workspaceId ?? "";
      if (workspaceId.length === 0) return;
      const domain = hrefToDashboardDomain(href);
      if (!domain) return;
      const scopeKey = { workspaceId, projectId: scope.projectId };
      void queryClient.prefetchQuery({
        queryKey: hubKeys.dashboard(scopeKey, domain),
        queryFn: () => fetchDashboard(domain, scopeKey),
        staleTime: HUB_QUERY_STALE_TIME_MS
      });
    },
    [router, queryClient, scope.workspaceId, scope.projectId]
  );
}
