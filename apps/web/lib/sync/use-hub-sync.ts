"use client";

import { useEffect, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { hubKeys, type DashboardDomain } from "@/lib/query/keys";
import { getBrowserSupabaseClient } from "@/lib/supabase-browser";
import {
  HUB_SYNC_EVENT,
  SHELL_SYNC_TABLES,
  SYNC_INVALIDATE_DEBOUNCE_MS,
  SYNC_INVALIDATION_MAP,
  hubSyncChannelName,
  type HubSyncPayload
} from "./sync-map";

export type HubSyncStatus = "live" | "degraded" | "unavailable";

export type HubSyncBroadcastMessage = {
  payload?: unknown;
};

export type HubSyncChannel = {
  on(
    eventType: "broadcast",
    filter: { event: string },
    callback: (message: HubSyncBroadcastMessage) => void
  ): HubSyncChannel;
  subscribe(callback: (status: string) => void): HubSyncChannel;
};

export type HubSyncClient = {
  channel(name: string, options: { config: { private: true } }): HubSyncChannel;
  removeChannel(channel: HubSyncChannel): Promise<unknown> | unknown;
};

type InvalidateClient = Pick<QueryClient, "invalidateQueries">;
type Timer = ReturnType<typeof setTimeout>;

export function hubWorkspaceQueryPrefix(workspaceId: string): readonly ["hub", string] {
  return ["hub", workspaceId] as const;
}

export function queryKeyMatchesWorkspaceDashboardDomain(
  queryKey: readonly unknown[],
  workspaceId: string,
  domain: DashboardDomain
): boolean {
  return (
    queryKey[0] === "hub" &&
    queryKey[1] === workspaceId &&
    queryKey[3] === "dashboard" &&
    queryKey[4] === domain
  );
}

export function invalidateWorkspaceDashboardDomain(
  queryClient: InvalidateClient,
  workspaceId: string,
  domain: DashboardDomain
): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => queryKeyMatchesWorkspaceDashboardDomain(query.queryKey, workspaceId, domain)
  });
}

function payloadTable(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const table = (payload as HubSyncPayload).table;
  return typeof table === "string" && table.length > 0 ? table : null;
}

function isShellSyncTable(table: string): boolean {
  return SHELL_SYNC_TABLES.includes(table as (typeof SHELL_SYNC_TABLES)[number]);
}

export function createHubSyncInvalidator(queryClient: InvalidateClient, workspaceId: string) {
  const domainTimers = new Map<DashboardDomain, Timer>();
  let shellTimer: Timer | null = null;

  function scheduleDomain(domain: DashboardDomain): void {
    const currentTimer = domainTimers.get(domain);
    if (currentTimer) clearTimeout(currentTimer);
    const nextTimer = setTimeout(() => {
      domainTimers.delete(domain);
      void invalidateWorkspaceDashboardDomain(queryClient, workspaceId, domain);
    }, SYNC_INVALIDATE_DEBOUNCE_MS);
    domainTimers.set(domain, nextTimer);
  }

  function scheduleShell(): void {
    if (shellTimer) clearTimeout(shellTimer);
    shellTimer = setTimeout(() => {
      shellTimer = null;
      void queryClient.invalidateQueries({ queryKey: hubKeys.shell() });
    }, SYNC_INVALIDATE_DEBOUNCE_MS);
  }

  function handlePayload(payload: unknown): void {
    const table = payloadTable(payload);
    if (!table) return;
    const domains = SYNC_INVALIDATION_MAP[table] ?? [];
    for (const domain of domains) scheduleDomain(domain);
    if (isShellSyncTable(table)) scheduleShell();
  }

  function catchUp(): void {
    void queryClient.invalidateQueries({ queryKey: hubWorkspaceQueryPrefix(workspaceId) });
  }

  function cancel(): void {
    for (const timer of domainTimers.values()) clearTimeout(timer);
    domainTimers.clear();
    if (shellTimer) {
      clearTimeout(shellTimer);
      shellTimer = null;
    }
  }

  return { handlePayload, catchUp, cancel };
}

export function subscribeHubSync(input: {
  client: HubSyncClient;
  queryClient: InvalidateClient;
  workspaceId: string;
  onStatus: (status: HubSyncStatus) => void;
}): () => void {
  const { client, queryClient, workspaceId, onStatus } = input;
  let subscribed = false;
  const invalidator = createHubSyncInvalidator(queryClient, workspaceId);
  onStatus("degraded");

  const channel = client
    .channel(hubSyncChannelName(workspaceId), { config: { private: true } })
    .on("broadcast", { event: HUB_SYNC_EVENT }, (message) => {
      invalidator.handlePayload(message.payload);
    })
    .subscribe((subscriptionStatus) => {
      if (subscriptionStatus === "SUBSCRIBED") {
        if (!subscribed) invalidator.catchUp();
        subscribed = true;
        onStatus("live");
      } else if (
        subscriptionStatus === "CHANNEL_ERROR" ||
        subscriptionStatus === "TIMED_OUT" ||
        subscriptionStatus === "CLOSED"
      ) {
        subscribed = false;
        onStatus("degraded");
      }
    });

  return () => {
    invalidator.cancel();
    void client.removeChannel(channel);
  };
}

export function useHubSync(input: { workspaceId: string; enabled?: boolean }): { status: HubSyncStatus } {
  const { workspaceId, enabled = true } = input;
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<HubSyncStatus>("unavailable");

  useEffect(() => {
    if (!enabled || workspaceId.length === 0) {
      setStatus("unavailable");
      return;
    }

    const client = getBrowserSupabaseClient() as HubSyncClient | null;
    if (!client) {
      setStatus("unavailable");
      return;
    }

    return subscribeHubSync({ client, queryClient, workspaceId, onStatus: setStatus });
  }, [enabled, queryClient, workspaceId]);

  return { status };
}
