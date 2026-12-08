import { QueryClient } from "@tanstack/react-query";

export const HUB_QUERY_STALE_TIME_MS = 15_000;
export const HUB_QUERY_GC_TIME_MS = 5 * 60_000;
// Shell picker lists (workspaces + projects) change rarely and are sync-invalidated on the
// relevant writes, so they can hold far longer than the 15s dashboard default.
export const HUB_SHELL_STALE_TIME_MS = 5 * 60_000;

export function createHubQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: HUB_QUERY_STALE_TIME_MS,
        gcTime: HUB_QUERY_GC_TIME_MS,
        // Live sync (HubSyncMount) invalidates the exact dashboard keys on every relevant table
        // write and runs catchUp() on (re)subscribe, so focus-refetch is pure thrash — it would
        // refetch every mounted dashboard on each tab focus past staleTime. Keep reconnect-refetch
        // as the catch-up backstop for when Realtime is unavailable/degraded.
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
        retry: 1
      },
      mutations: {
        retry: 0
      }
    }
  });
}
