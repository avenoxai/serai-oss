"use client";

import { useEffect, useState } from "react";
import { Building2, ChevronDown, ChevronsUpDown, FolderKanban, Layers } from "lucide-react";
import { cn } from "@/lib/utils";
import type { EnvironmentScope } from "@/lib/scope-cookies";
import type { ShellWorkspace } from "./shell-data";
import type { ShellProject } from "./shell-projects-context";

type ProjectPickerComponent = typeof import("./topbar-project-picker").TopbarProjectPicker;
type EnvPickerComponent = typeof import("./topbar-env-picker").TopbarEnvPicker;
type WorkspaceSwitcherComponent = typeof import("./sidebar-workspace-switcher").SidebarWorkspaceSwitcher;

type ProjectPickerProps = {
  defaultProjectId?: string | null;
  projects: ShellProject[];
};

type EnvPickerProps = {
  defaultEnv?: EnvironmentScope;
};

type WorkspaceSwitcherProps = {
  collapsed: boolean;
  defaultWorkspaceId?: string | null;
  workspaces: ShellWorkspace[];
};

function ProjectPickerFallback({ defaultProjectId = null, projects }: ProjectPickerProps) {
  const selectedId = defaultProjectId ?? projects[0]?.id ?? "";
  const current = projects.find((project) => project.id === selectedId) ?? projects[0];

  return (
    <button
      type="button"
      aria-disabled="true"
      className="flex min-w-0 max-w-[40vw] items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm text-muted-foreground md:max-w-none"
    >
      <FolderKanban className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate font-medium text-foreground">{current?.name ?? "No project"}</span>
      <ChevronDown className="h-3 w-3" />
    </button>
  );
}

function EnvPickerFallback({ defaultEnv = "Demo" }: EnvPickerProps) {
  return (
    <button
      type="button"
      aria-disabled="true"
      className="flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm text-muted-foreground"
    >
      <Layers className="h-3.5 w-3.5" />
      <span className="font-medium text-foreground">{defaultEnv}</span>
      <ChevronDown className="h-3 w-3" />
    </button>
  );
}

function WorkspaceSwitcherFallback({
  collapsed,
  defaultWorkspaceId = null,
  workspaces
}: WorkspaceSwitcherProps) {
  const selectedId = defaultWorkspaceId ?? workspaces[0]?.id ?? "";
  const current = workspaces.find((workspace) => workspace.id === selectedId) ?? workspaces[0];

  return (
    <div className="flex w-full items-center gap-1">
      <button
        type="button"
        aria-disabled="true"
        className={cn(
          "flex flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm font-medium text-muted-foreground",
          collapsed && "justify-center px-0"
        )}
      >
        <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
          <Building2 className="h-3 w-3" />
        </div>
        {!collapsed && (
          <>
            <span className="flex-1 truncate text-foreground">{current?.name ?? "Workspace"}</span>
            <ChevronsUpDown className="h-3 w-3" />
          </>
        )}
      </button>
    </div>
  );
}

export function DeferredTopbarProjectPicker(props: ProjectPickerProps) {
  const [ProjectPicker, setProjectPicker] = useState<ProjectPickerComponent | null>(null);

  useEffect(() => {
    let active = true;
    import("./topbar-project-picker").then((mod) => {
      if (active) setProjectPicker(() => mod.TopbarProjectPicker);
    });
    return () => {
      active = false;
    };
  }, []);

  return ProjectPicker ? <ProjectPicker {...props} /> : <ProjectPickerFallback {...props} />;
}

export function DeferredTopbarEnvPicker(props: EnvPickerProps) {
  const [EnvPicker, setEnvPicker] = useState<EnvPickerComponent | null>(null);

  useEffect(() => {
    let active = true;
    import("./topbar-env-picker").then((mod) => {
      if (active) setEnvPicker(() => mod.TopbarEnvPicker);
    });
    return () => {
      active = false;
    };
  }, []);

  return EnvPicker ? <EnvPicker {...props} /> : <EnvPickerFallback {...props} />;
}

export function DeferredSidebarWorkspaceSwitcher(props: WorkspaceSwitcherProps) {
  const [WorkspaceSwitcher, setWorkspaceSwitcher] = useState<WorkspaceSwitcherComponent | null>(null);

  useEffect(() => {
    let active = true;
    import("./sidebar-workspace-switcher").then((mod) => {
      if (active) setWorkspaceSwitcher(() => mod.SidebarWorkspaceSwitcher);
    });
    return () => {
      active = false;
    };
  }, []);

  return WorkspaceSwitcher ? <WorkspaceSwitcher {...props} /> : <WorkspaceSwitcherFallback {...props} />;
}
