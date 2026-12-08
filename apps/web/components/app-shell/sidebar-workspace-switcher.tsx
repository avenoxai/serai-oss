"use client";

import dynamic from "next/dynamic";
import { useState } from "react";
import { Building2, ChevronsUpDown, Check, Plus } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { SCOPE_PROJECT_COOKIE, SCOPE_WORKSPACE_COOKIE, writeScopeCookie } from "@/lib/scope-cookies";
import { cn } from "@/lib/utils";
import { useHubScope } from "./hub-scope-context";
import type { ShellWorkspace } from "./shell-data";

const CreateWorkspaceDialog = dynamic(
  () => import("@/components/workspace/create-workspace-dialog").then((mod) => mod.CreateWorkspaceDialog),
  { ssr: false }
);

export function SidebarWorkspaceSwitcher({
  collapsed,
  defaultWorkspaceId = null,
  workspaces
}: {
  collapsed: boolean;
  defaultWorkspaceId?: string | null;
  workspaces: ShellWorkspace[];
}) {
  const scope = useHubScope();
  const [createOpen, setCreateOpen] = useState(false);
  const [createActivated, setCreateActivated] = useState(false);
  const selectedId = scope.workspaceId ?? defaultWorkspaceId ?? workspaces[0]?.id ?? "";
  const current = workspaces.find((workspace) => workspace.id === selectedId) ?? workspaces[0];

  const onSelect = (id: string) => {
    writeScopeCookie(SCOPE_WORKSPACE_COOKIE, id);
    writeScopeCookie(SCOPE_PROJECT_COOKIE, "");
    scope.setScope({ workspaceId: id, projectId: null });
  };

  return (
    <div className="flex w-full items-center gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={cn(
              "flex flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm font-medium transition-colors hover:bg-accent",
              collapsed && "justify-center px-0"
            )}
          >
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Building2 className="h-3 w-3" />
            </div>
            {!collapsed && (
              <>
                <span className="flex-1 truncate">{current?.name ?? "Workspace"}</span>
                <ChevronsUpDown className="h-3 w-3 text-muted-foreground" />
              </>
            )}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuLabel className="text-[10px] uppercase tracking-wider text-muted-foreground">
            Workspaces
          </DropdownMenuLabel>
          {workspaces.map((workspace) => (
            <DropdownMenuItem key={workspace.id} className="gap-2" onSelect={() => onSelect(workspace.id)}>
              <div className="flex h-5 w-5 items-center justify-center rounded-md bg-primary text-primary-foreground">
                <Building2 className="h-2.5 w-2.5" />
              </div>
              <span className="flex-1 text-sm">{workspace.name}</span>
              {workspace.id === current?.id && <Check className="h-3.5 w-3.5" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="gap-2 text-muted-foreground"
            onSelect={() => {
              // Defer so the dropdown's close-autofocus settles before the dialog mounts its
              // focus trap — otherwise the Radix menu/dialog hand-off races and the dialog can
              // open without focus.
              setCreateActivated(true);
              setTimeout(() => setCreateOpen(true), 0);
            }}
          >
            <Plus className="h-3 w-3" /> New workspace
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {createActivated ? (
        <CreateWorkspaceDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreated={({ workspace }) => {
            // Switch into the freshly created workspace. The scope change trips the app-shell's
            // workspace-id effect, which re-fetches the shell so the new workspace appears in this
            // list — no manual invalidation here (kept client-side by contract).
            onSelect(workspace.id);
          }}
        />
      ) : null}
    </div>
  );
}
