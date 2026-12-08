"use client";

import dynamic from "next/dynamic";
import { useState } from "react";
import { Check, ChevronDown, FolderKanban, Plus } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { SCOPE_PROJECT_COOKIE, writeScopeCookie } from "@/lib/scope-cookies";
import { useHubScope } from "./hub-scope-context";
import { useShellProjects, type ShellProject } from "./shell-projects-context";

const CreateProjectDialog = dynamic(
  () => import("@/components/projects/create-project-dialog").then((mod) => mod.CreateProjectDialog),
  { ssr: false }
);

export function TopbarProjectPicker({
  defaultProjectId = null,
  projects
}: {
  defaultProjectId?: string | null;
  projects: ShellProject[];
}) {
  const scope = useHubScope();
  const { setProjects } = useShellProjects();
  const [createOpen, setCreateOpen] = useState(false);
  const [createActivated, setCreateActivated] = useState(false);
  const selectedId = scope.projectId ?? defaultProjectId ?? projects[0]?.id ?? "";
  const current = projects.find((p) => p.id === selectedId) ?? projects[0];

  const onSelect = (id: string) => {
    writeScopeCookie(SCOPE_PROJECT_COOKIE, id);
    scope.setScope({ projectId: id });
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger className="flex min-w-0 max-w-[40vw] items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm transition-colors hover:bg-accent md:max-w-none">
          <FolderKanban className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{current?.name ?? "No project"}</span>
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuLabel className="text-xs text-muted-foreground">
            Switch project
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {projects.length === 0 ? (
            <DropdownMenuItem disabled>No projects</DropdownMenuItem>
          ) : projects.map((project) => (
            <DropdownMenuItem
              key={project.id}
              onSelect={() => onSelect(project.id)}
              className="flex items-center justify-between gap-2"
            >
              <span>{project.name}</span>
              {project.id === selectedId && <Check className="h-3.5 w-3.5" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="gap-1.5 text-muted-foreground"
            onSelect={() => {
              // Defer so the dropdown's close-autofocus settles before the dialog mounts its
              // focus trap — otherwise the Radix menu/dialog hand-off races and the dialog can
              // open without focus.
              setCreateActivated(true);
              setTimeout(() => setCreateOpen(true), 0);
            }}
          >
            <Plus className="h-3.5 w-3.5" /> New project
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {createActivated ? (
        <CreateProjectDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreated={(project) => {
            // Merge the new project into the shell picker list (setProjects also invalidates the
            // shell query so the authoritative list re-syncs) and switch scope into it.
            setProjects((rows) => [...rows.filter((row) => row.id !== project.id), project]);
            onSelect(project.id);
          }}
        />
      ) : null}
    </>
  );
}
