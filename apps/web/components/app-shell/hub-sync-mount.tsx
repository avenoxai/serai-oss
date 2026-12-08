"use client";

import { useEffect } from "react";
import { useHubSync, type HubSyncStatus } from "@/lib/sync/use-hub-sync";
import { useHubScope } from "./hub-scope-context";

export function HubSyncMount({ onStatusChange }: { onStatusChange: (status: HubSyncStatus) => void }) {
  const scope = useHubScope();
  const { status } = useHubSync({ workspaceId: scope.workspaceId ?? "", enabled: Boolean(scope.workspaceId) });

  useEffect(() => {
    onStatusChange(status);
  }, [onStatusChange, status]);

  return null;
}
