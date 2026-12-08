"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sidebar } from "./sidebar";
import { Topbar } from "./topbar";
import { SectionTabs } from "./section-tabs";
import type { EnvironmentScope } from "@/lib/scope-cookies";
import { hubKeys } from "@/lib/query/keys";
import { HUB_SHELL_STALE_TIME_MS } from "@/lib/query/client";
import { rowsForActiveWorkspace } from "@/lib/shell-scope";
import type { HubSyncStatus } from "@/lib/sync/use-hub-sync";
import { useHubScope } from "./hub-scope-context";
import { HubSyncStatusProvider } from "./hub-sync-status-context";
import { fetchShellData, type ShellData, type ShellWorkspace } from "./shell-data";
import { ShellProjectsProvider, type ShellProject } from "./shell-projects-context";
import type { AccountMenuIdentity } from "./account-menu";
import { SkipToContent } from "@/components/ui-bits/skip-to-content";

const COOKIE_NAME = "serai_sidebar_collapsed";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

const HubSyncMount = dynamic(() => import("./hub-sync-mount").then((mod) => mod.HubSyncMount), {
  ssr: false
});

function writeCookie(value: boolean) {
  if (typeof document === "undefined") return;
  document.cookie = `${COOKIE_NAME}=${value ? "1" : "0"}; path=/; max-age=${COOKIE_MAX_AGE}`;
}

export function AppShell({
  children,
  defaultCollapsed = false,
  defaultWorkspaceId = null,
  defaultProjectId = null,
  defaultEnv,
  workspaces,
  projects,
  initialIdentity = null
}: {
  children: React.ReactNode;
  defaultCollapsed?: boolean;
  defaultWorkspaceId?: string | null;
  defaultProjectId?: string | null;
  defaultEnv?: EnvironmentScope;
  workspaces: ShellWorkspace[];
  projects: ShellProject[];
  initialIdentity?: AccountMenuIdentity | null;
}) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [shellProjects, setShellProjects] = useState(projects);
  const [shellProjectsWorkspaceId, setShellProjectsWorkspaceId] = useState<string | null>(
    defaultWorkspaceId ?? scope.workspaceId
  );
  const [syncStatus, setSyncStatus] = useState<HubSyncStatus>("unavailable");
  const lastWorkspaceId = useRef(scope.workspaceId);
  const initialWorkspaceId = useRef(defaultWorkspaceId ?? scope.workspaceId);
  const initialShellData = useMemo<ShellData>(() => ({ workspaces, projects }), [projects, workspaces]);
  const shellQuery = useQuery({
    queryKey: hubKeys.shell(scope.workspaceId),
    queryFn: () => fetchShellData(scope.workspaceId),
    initialData: initialWorkspaceId.current === scope.workspaceId ? initialShellData : undefined,
    // Workspaces + projects change rarely and live sync invalidates hubKeys.shell() on the
    // relevant writes (plus the workspace-switch effect below), so hold this far longer than
    // the 15s dashboard default and never refetch it on tab focus.
    staleTime: HUB_SHELL_STALE_TIME_MS,
    refetchOnWindowFocus: false
  });

  useEffect(() => {
    if (lastWorkspaceId.current === scope.workspaceId) return;
    lastWorkspaceId.current = scope.workspaceId;
    void queryClient.invalidateQueries({ queryKey: hubKeys.shell() });
  }, [queryClient, scope.workspaceId]);

  useEffect(() => {
    if (!shellQuery.data) return;
    setShellProjectsWorkspaceId(scope.workspaceId);
    setShellProjects(shellQuery.data.projects);
  }, [scope.workspaceId, shellQuery.data]);

  // Scope changes render before effects run. Gate the local picker shadow synchronously so the
  // previous workspace's projects cannot flash in the topbar while the re-keyed shell fetch lands.
  const visibleShellProjects = rowsForActiveWorkspace(
    shellProjects,
    shellProjectsWorkspaceId,
    scope.workspaceId
  );

  const handleSetProjects = useCallback<React.Dispatch<React.SetStateAction<ShellProject[]>>>(
    (next) => {
      setShellProjectsWorkspaceId(scope.workspaceId);
      setShellProjects(next);
      // Only refresh the shell picker. Do NOT invalidate the dashboard("projects") query here:
      // the Projects page syncs FROM that query into setProjects on every query.data change, so
      // re-invalidating it would refetch -> new envelope (fresh meta.generatedAt) -> a new
      // query.data reference -> the page's effect calls setProjects again -> invalidate ... an
      // unbounded refetch loop the whole time the page is mounted. The Projects page owns
      // dashboard("projects") invalidation on real create/rename/delete via invalidateProjects().
      void queryClient.invalidateQueries({ queryKey: hubKeys.shell() });
    },
    [queryClient, scope.workspaceId]
  );

  const shellProjectContext = useMemo(
    () => ({ projects: visibleShellProjects, setProjects: handleSetProjects }),
    [handleSetProjects, visibleShellProjects]
  );
  const shellWorkspaces = shellQuery.data?.workspaces ?? workspaces;

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      writeCookie(next);
      return next;
    });
  }, []);

  return (
    <ShellProjectsProvider value={shellProjectContext}>
      <HubSyncMount onStatusChange={setSyncStatus} />
      <div className="flex min-h-screen text-foreground">
        <SkipToContent />
        <Sidebar
          collapsed={collapsed}
          defaultWorkspaceId={defaultWorkspaceId}
          workspaces={shellWorkspaces}
          syncStatus={syncStatus}
          onToggleCollapsed={toggleCollapsed}
          mobileOpen={mobileOpen}
          onMobileOpenChange={setMobileOpen}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <Topbar
            onMobileMenuClick={() => setMobileOpen(true)}
            defaultProjectId={defaultProjectId}
            defaultEnv={defaultEnv}
            projects={visibleShellProjects}
            initialIdentity={initialIdentity}
          />
          <SectionTabs />
          {/* Single content column shared with SectionTabs (same max-w/px) so the
              tab strip and every page header line up on wide screens, regardless
              of whether a page brings its own max-w-7xl wrapper. */}
          <main
            id="main-content"
            tabIndex={-1}
            className="mx-auto w-full max-w-7xl flex-1 px-5 py-6 outline-none md:px-7 md:py-7 lg:px-8 lg:py-8"
          >
            {/* Publish the shell's single HubSyncStatus to the page tree so surfaces (e.g. the
                approvals sync-down banner) can read it without opening a second realtime channel. */}
            <HubSyncStatusProvider value={syncStatus}>{children}</HubSyncStatusProvider>
          </main>
        </div>
      </div>
    </ShellProjectsProvider>
  );
}
