"use client";

import { useQuery } from "@tanstack/react-query";
import { fetchDashboard, type DashboardParams } from "./api-client";
import { hubKeys, type DashboardDomain, type HubScopeKey } from "./keys";
import { dashboardPollFallbackInterval } from "../sync/sync-map";

export function normalizeDashboardParams(params?: DashboardParams): Record<string, string | number | null> | undefined {
  if (!params) return undefined;
  const normalized: Record<string, string | number | null> = {};
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value !== undefined) normalized[key] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function useDashboardQuery<T>(domain: DashboardDomain, scope: HubScopeKey, params?: DashboardParams) {
  const normalizedParams = normalizeDashboardParams(params);
  return useQuery({
    queryKey: normalizedParams ? hubKeys.dashboardWith(scope, domain, normalizedParams) : hubKeys.dashboard(scope, domain),
    queryFn: async () => {
      const result = await fetchDashboard<T>(domain, scope, normalizedParams);
      if (typeof window !== "undefined") {
        performance.mark("serai:route-data-ready", { detail: { domain, workspaceId: scope.workspaceId, projectId: scope.projectId } });
        window.dispatchEvent(new CustomEvent("serai:route-data-ready", {
          detail: { domain, workspaceId: scope.workspaceId, projectId: scope.projectId }
        }));
      }
      return result;
    },
    enabled: scope.workspaceId.length > 0,
    refetchInterval: dashboardPollFallbackInterval(domain)
  });
}
