"use client";

import { useQuery } from "@tanstack/react-query";
import { dashboardPollFallbackInterval } from "../sync/sync-map";
import { HubApiError, type DashboardParams } from "./api-client";
import { normalizeDashboardParams } from "./hooks";
import { hubKeys, type HubScopeKey } from "./keys";
import type { DashboardEnvelope } from "./types";

function scratchpadUrl(scope: HubScopeKey, params?: DashboardParams): string {
  const search = new URLSearchParams();
  search.set("workspaceId", scope.workspaceId);
  if (scope.projectId) search.set("projectId", scope.projectId);
  for (const [key, value] of Object.entries(params ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  return `/api/scratchpad?${search.toString()}`;
}

function isEnvelope<T>(value: unknown): value is DashboardEnvelope<T> {
  return typeof value === "object" && value !== null && "data" in value && "meta" in value;
}

async function fetchScratchpad<T>(scope: HubScopeKey, params?: DashboardParams): Promise<DashboardEnvelope<T>> {
  const response = await fetch(scratchpadUrl(scope, params), {
    cache: "no-store",
    credentials: "same-origin"
  });
  const body = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error
      : `Scratchpad request failed with status ${response.status}`;
    throw new HubApiError(response.status, message);
  }
  if (!isEnvelope<T>(body)) throw new HubApiError(response.status, "Malformed scratchpad response");
  return body;
}

export function useScratchpadDashboardQuery<T>(scope: HubScopeKey, params?: DashboardParams) {
  const normalizedParams = normalizeDashboardParams(params);
  return useQuery({
    queryKey: normalizedParams
      ? hubKeys.dashboardWith(scope, "scratchpad", normalizedParams)
      : hubKeys.dashboard(scope, "scratchpad"),
    queryFn: () => fetchScratchpad<T>(scope, normalizedParams),
    enabled: scope.workspaceId.length > 0,
    refetchInterval: dashboardPollFallbackInterval("scratchpad")
  });
}

export const scratchpadApiForTests = {
  scratchpadUrl
};
