"use client";

// Client scope context (hub-warp-v1 wave-2 contract file).
// The single client-side source for "which workspace/project am I looking at". Converted
// pages key their queries on this; useHubSync subscribes to the workspace channel from it;
// pickers call setScope instead of router.refresh() so a scope switch is a cache re-key,
// not a full server re-render. Cookies are still written by the pickers (SSR + API-route
// fallback read them) — this context is the reactive mirror, not a replacement.

import { createContext, useContext, useMemo, useState } from "react";

export type HubScope = {
  // null only when the user has no workspaces at all (empty state).
  workspaceId: string | null;
  // null = default project for the workspace (server resolves); pages pass it through.
  projectId: string | null;
};

type HubScopeContextValue = HubScope & {
  setScope: (next: Partial<HubScope>) => void;
};

const HubScopeContext = createContext<HubScopeContextValue | null>(null);

export function HubScopeProvider({
  children,
  defaultWorkspaceId,
  defaultProjectId,
  // Picker-visible workspaces; first entry mirrors the sidebar's default selection so a
  // cookie-less first visit still yields a concrete workspaceId for query keys + sync.
  workspaceIds
}: {
  children: React.ReactNode;
  defaultWorkspaceId: string | null;
  defaultProjectId: string | null;
  workspaceIds: string[];
}) {
  const [scope, setScopeState] = useState<HubScope>({
    workspaceId: defaultWorkspaceId ?? workspaceIds[0] ?? null,
    projectId: defaultProjectId
  });

  const value = useMemo<HubScopeContextValue>(
    () => ({
      ...scope,
      setScope: (next) =>
        setScopeState((current) => ({
          workspaceId: next.workspaceId !== undefined ? next.workspaceId : current.workspaceId,
          // Switching workspace without naming a project resets to the default project.
          projectId:
            next.projectId !== undefined
              ? next.projectId
              : next.workspaceId !== undefined && next.workspaceId !== current.workspaceId
                ? null
                : current.projectId
        }))
    }),
    [scope]
  );

  return <HubScopeContext.Provider value={value}>{children}</HubScopeContext.Provider>;
}

export function useHubScope(): HubScopeContextValue {
  const value = useContext(HubScopeContext);
  if (!value) {
    throw new Error("useHubScope must be used inside HubScopeProvider (hub app shell).");
  }
  return value;
}
