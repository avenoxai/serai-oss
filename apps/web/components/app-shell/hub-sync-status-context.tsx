"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { HubSyncStatus } from "@/lib/sync/use-hub-sync";

/**
 * Exposes the app-shell's single {@link HubSyncStatus} (owned by AppShell, fed by the one
 * HubSyncMount subscription) to page-tree descendants. Reading it through context — rather
 * than each surface calling useHubSync again — avoids opening a SECOND realtime channel per
 * page. Defaults to "unavailable" so a component rendered outside the provider degrades safe.
 */
const HubSyncStatusContext = createContext<HubSyncStatus>("unavailable");

export function HubSyncStatusProvider({
  value,
  children
}: {
  value: HubSyncStatus;
  children: ReactNode;
}) {
  return <HubSyncStatusContext.Provider value={value}>{children}</HubSyncStatusContext.Provider>;
}

export function useHubSyncStatus(): HubSyncStatus {
  return useContext(HubSyncStatusContext);
}
