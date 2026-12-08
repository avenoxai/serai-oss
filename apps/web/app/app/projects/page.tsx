"use client";

import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, FolderKanban, GitBranch, Loader2, Pencil, Plus, Users, X } from "lucide-react";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CreateProjectDialog } from "@/components/projects/create-project-dialog";
import { Input } from "@/components/ui/input";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { SurfaceHero } from "@/components/ui-bits/surface-onboarding";
import { PageHeader } from "@/components/ui-bits/page-header";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { useShellProjects, type ShellProject } from "@/components/app-shell/shell-projects-context";
import { NoWorkspaceState } from "@/components/workspace/no-workspace-state";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import { useDashboardQuery } from "@/lib/query/hooks";
import { hubKeys } from "@/lib/query/keys";

type ProjectRow = ShellProject & {
  id: string;
  workspaceId?: string;
  ownerId?: string;
  slug: string;
  name: string;
  createdAt?: string;
};

function formatWhen(value: string | undefined): string {
  if (!value) return "unknown";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return "—";
  return new Date(parsed).toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

function ProjectsSkeleton() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Projects"
        subtitle="Scoped envelopes for context, receipts, skills, and approvals."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

export default function ProjectsPage() {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const { setProjects } = useShellProjects();
  const query = useDashboardQuery<ProjectRow[]>(
    "projects",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId },
    { limit: 200 }
  );
  const [projects, setLocalProjects] = useState<ProjectRow[]>([]);
  const [createOpen, setCreateOpen] = useState(false);

  // Clear the local shadow on scope change so the cross-scope transition does not render the
  // previous workspace's projects until the re-keyed query resolves.
  useEffect(() => {
    setLocalProjects([]);
  }, [scope.workspaceId, scope.projectId]);

  useEffect(() => {
    if (!query.data?.data) return;
    setLocalProjects(query.data.data);
    setProjects(query.data.data);
  }, [query.data, setProjects]);

  const invalidateProjects = useCallback(() => {
    const queryScope = { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId };
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "projects") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "workspace") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.shell() });
  }, [queryClient, scope.projectId, scope.workspaceId]);

  const handleRename = useCallback(
    async (id: string, nextName: string): Promise<boolean> => {
      const trimmed = nextName.trim();
      if (!trimmed) {
        void showErrorToast("Project name is required.");
        return false;
      }
      const previous = projects.find((project) => project.id === id);
      if (!previous) return false;
      if (previous.name === trimmed) return true;

      // Optimistic — revert on failure so the row never silently drops the user's edit.
      setLocalProjects((rows) => rows.map((row) => (row.id === id ? { ...row, name: trimmed } : row)));
      setProjects((rows) => rows.map((row) => (row.id === id ? { ...row, name: trimmed } : row)));
      try {
        const response = await fetch(`/api/projects/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed })
        });
        const payload = (await response.json().catch(() => ({}))) as { data?: { project?: ProjectRow }; error?: string };
        if (!response.ok || !payload.data?.project) {
          setLocalProjects((rows) => rows.map((row) => (row.id === id ? previous : row)));
          setProjects((rows) => rows.map((row) => (row.id === id ? previous : row)));
          void showErrorToast("Could not rename project", { description: payload.error ?? "Try again in a moment." });
          return false;
        }
        setLocalProjects((rows) => rows.map((row) => (row.id === id ? payload.data!.project! : row)));
        setProjects((rows) => rows.map((row) => (row.id === id ? payload.data!.project! : row)));
        invalidateProjects();
        void showSuccessToast("Project renamed", {
          description: `Stable id ${id.slice(0, 8)}… is unchanged.`
        });
        return true;
      } catch {
        setLocalProjects((rows) => rows.map((row) => (row.id === id ? previous : row)));
        setProjects((rows) => rows.map((row) => (row.id === id ? previous : row)));
        void showErrorToast("Network error", { description: "Could not reach the hub." });
        return false;
      }
    },
    [invalidateProjects, projects, setProjects]
  );

  const visibleProjects = projects.length > 0 || !query.data?.data ? projects : query.data.data;

  if (!scope.workspaceId) {
    return <NoWorkspaceState title="Projects" />;
  }
  if (query.isPending && visibleProjects.length === 0) return <ProjectsSkeleton />;
  if (query.isError && visibleProjects.length === 0) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Projects" subtitle="Live data unavailable" />
        <DataStatePanel
          state={dataStateFromErrorMessage(query.error.message)}
          title="Projects data could not be loaded"
        />
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Projects"
        subtitle="Scoped envelopes for context, receipts, skills, and approvals."
        actions={
          <Button size="sm" className="gap-1.5" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            New project
          </Button>
        }
      />

      <SurfaceHero
        title="Projects own scope"
        subtitle="A project pins which docs, skills, soul, and tool routes appear in a surface's context bundle. Workspaces own people; projects own state."
        status={{ tone: "live", label: `${visibleProjects.length} project${visibleProjects.length === 1 ? "" : "s"}` }}
        tiles={[
          {
            icon: FolderKanban,
            title: "Scoped state",
            subtitle: "Receipts, approvals, and skills tagged at the project boundary."
          },
          {
            icon: GitBranch,
            title: "Stable IDs",
            subtitle: "Renaming a project never breaks .serai/config.json, hooks, or receipts."
          },
          {
            icon: Users,
            title: "Multi-agent",
            subtitle: "Same project, many surfaces — Codex, Claude Code, Hermes."
          }
        ]}
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">All projects</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          {visibleProjects.length === 0 ? (
            <EmptyState
              className="col-span-full border-0 shadow-none"
              title="No projects yet"
              description={<>Click <span className="font-semibold">New project</span> above to create your first scoped envelope.</>}
            />
          ) : (
            visibleProjects.map((project) => (
              <ProjectCard key={project.id} project={project} onRename={handleRename} />
            ))
          )}
        </CardContent>
      </Card>

      <CreateProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(project) => {
          const merge = (rows: ProjectRow[]) =>
            [...rows.filter((row) => row.id !== project.id), project].sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
          setLocalProjects(merge);
          setProjects(merge);
          invalidateProjects();
        }}
      />
    </div>
  );
}

function ProjectCard({
  project,
  onRename
}: {
  project: ProjectRow;
  onRename: (id: string, name: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(project.name);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(project.name);
  }, [project.name]);

  const commit = useCallback(async () => {
    setSaving(true);
    const ok = await onRename(project.id, draft);
    setSaving(false);
    if (ok) setEditing(false);
    else setDraft(project.name);
  }, [draft, onRename, project.id, project.name]);

  const cancel = useCallback(() => {
    setDraft(project.name);
    setEditing(false);
  }, [project.name]);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {editing ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void commit();
              }}
              className="flex items-center gap-1"
            >
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancel();
                  }
                }}
                autoFocus
                disabled={saving}
                className="h-8 text-sm"
                aria-label="Project name"
              />
              <Button
                type="submit"
                size="sm"
                variant="ghost"
                className="h-8 px-2"
                disabled={saving || !draft.trim()}
                aria-label="Save name"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 px-2"
                onClick={cancel}
                disabled={saving}
                aria-label="Cancel rename"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="group inline-flex max-w-full items-center gap-1.5 text-left"
            >
              <span className="truncate text-sm font-semibold text-foreground">{project.name}</span>
              <Pencil className="h-3 w-3 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
            </button>
          )}
          <p className="mt-1 truncate font-mono text-[10px] text-muted-foreground">{project.slug}</p>
        </div>
        <StatusPill tone="live" withDot>
          active
        </StatusPill>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <Badge variant="outline" className="font-mono text-[10px]" title="Stable internal id — survives renames">
          {project.id.slice(0, 12)}…
        </Badge>
        <span>created {formatWhen(project.createdAt)}</span>
      </div>
    </div>
  );
}
