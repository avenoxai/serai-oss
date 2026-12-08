"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { HUB_HOME_PATH } from "@/lib/nav";
import { BrandLogo } from "./brand-logo";
import { DeferredSidebarWorkspaceSwitcher } from "./deferred-scope-pickers";
import { SidebarNav } from "./sidebar-nav";
import { SidebarStatusCard } from "./sidebar-status-card";
import type { ShellWorkspace } from "./shell-data";
import type { HubSyncStatus } from "@/lib/sync/use-hub-sync";

const MobileSidebarSheet = dynamic(() => import("./mobile-sidebar-sheet").then((mod) => mod.MobileSidebarSheet), {
  ssr: false
});

function SidebarBrand({
  collapsed,
  onToggleCollapsed,
  showCollapse = true
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  showCollapse?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex w-full items-center",
        collapsed ? "justify-center" : "justify-between gap-2"
      )}
    >
      <Link
        href={HUB_HOME_PATH}
        className={cn(
          "flex min-w-0 items-center rounded-md text-foreground transition-opacity hover:opacity-75",
          collapsed && "justify-center"
        )}
        aria-label="Serai home"
      >
        <BrandLogo
          variant={collapsed ? "mark" : "lockup"}
          className={collapsed ? "h-[1.28rem] w-[1.28rem]" : "w-[5.12rem]"}
        />
      </Link>
      {showCollapse && !collapsed && (
        <button
          type="button"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0"
          onClick={onToggleCollapsed}
          aria-label="Collapse sidebar"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

function SidebarBody({
  collapsed,
  onToggleCollapsed,
  defaultWorkspaceId,
  workspaces,
  syncStatus,
  showCollapse = true
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  defaultWorkspaceId?: string | null;
  workspaces: ShellWorkspace[];
  syncStatus: HubSyncStatus;
  showCollapse?: boolean;
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 items-center border-b border-border px-3">
        <SidebarBrand collapsed={collapsed} onToggleCollapsed={onToggleCollapsed} showCollapse={showCollapse} />
      </div>
      {!collapsed && (
        <div className="border-b border-border px-3 py-2">
          <DeferredSidebarWorkspaceSwitcher
            collapsed={false}
            defaultWorkspaceId={defaultWorkspaceId}
            workspaces={workspaces}
          />
        </div>
      )}
      <SidebarNav collapsed={collapsed} />
      <div className="border-t border-border p-3">
        <SidebarStatusCard collapsed={collapsed} onToggleCollapsed={onToggleCollapsed} syncStatus={syncStatus} />
      </div>
    </div>
  );
}

export function Sidebar({
  collapsed,
  defaultWorkspaceId = null,
  workspaces,
  syncStatus,
  onToggleCollapsed,
  mobileOpen,
  onMobileOpenChange
}: {
  collapsed: boolean;
  defaultWorkspaceId?: string | null;
  workspaces: ShellWorkspace[];
  syncStatus: HubSyncStatus;
  onToggleCollapsed: () => void;
  mobileOpen: boolean;
  onMobileOpenChange: (open: boolean) => void;
}) {
  return (
    <>
      <aside
        className={cn(
          "sticky top-0 hidden h-screen shrink-0 flex-col self-start border-r border-border bg-card transition-[width] duration-200 ease-out md:flex",
          collapsed ? "w-16" : "w-60"
        )}
      >
        <SidebarBody
          collapsed={collapsed}
          defaultWorkspaceId={defaultWorkspaceId}
          workspaces={workspaces}
          syncStatus={syncStatus}
          onToggleCollapsed={onToggleCollapsed}
        />
      </aside>
      {mobileOpen ? (
        <MobileSidebarSheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
          <SidebarBody
            collapsed={false}
            defaultWorkspaceId={defaultWorkspaceId}
            workspaces={workspaces}
            syncStatus={syncStatus}
            onToggleCollapsed={() => onMobileOpenChange(false)}
            showCollapse={false}
          />
        </MobileSidebarSheet>
      ) : null}
    </>
  );
}
