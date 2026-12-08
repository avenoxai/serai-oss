"use client";

import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Pencil, Plus, X } from "lucide-react";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import { Button } from "@/components/ui/button";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import { Input } from "@/components/ui/input";
import { hubKeys } from "@/lib/query/keys";

export interface WorkspaceLifecycleProps {
  workspaceId: string | null;
  workspaceName: string;
  /** When false, hide the inline-rename affordance (e.g. demo mode). */
  renameEnabled?: boolean;
}

export function WorkspaceLifecyclePanel({
  workspaceId,
  workspaceName,
  renameEnabled = true
}: WorkspaceLifecycleProps) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [name, setName] = useState(workspaceName);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(workspaceName);
  const [saving, setSaving] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    setName(workspaceName);
    setDraft(workspaceName);
  }, [workspaceName]);

  const invalidateWorkspaceLifecycle = useCallback(() => {
    const queryScope = { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId };
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "workspace") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "members") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "projects") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.shell() });
  }, [queryClient, scope.projectId, scope.workspaceId]);

  const handleRename = useCallback(async () => {
    const trimmed = draft.trim();
    if (!workspaceId || !trimmed || trimmed === name) {
      setEditing(false);
      setDraft(name);
      return;
    }
    setSaving(true);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmed })
      });
      const payload = (await response.json().catch(() => ({}))) as {
        data?: { workspace?: { name: string } };
        error?: string;
      };
      if (!response.ok || typeof payload.data?.workspace?.name !== "string" || !payload.data.workspace.name.trim()) {
        void showErrorToast("Could not rename workspace", {
          description: payload.error ?? "Try again in a moment."
        });
        // Keep the attempted name in the editor so the user can retry.
        return;
      }
      const next = payload.data.workspace.name;
      setName(next);
      setDraft(next);
      setEditing(false);
      void showSuccessToast("Workspace renamed", {
        description: `Stable id ${workspaceId.slice(0, 8)}… is unchanged.`
      });
      invalidateWorkspaceLifecycle();
    } catch {
      void showErrorToast("Network error", { description: "Could not reach the hub." });
      // A failed request must not discard the editable draft.
    } finally {
      setSaving(false);
    }
  }, [draft, invalidateWorkspaceLifecycle, name, workspaceId]);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Active workspace
          </p>
          {editing ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void handleRename();
              }}
              className="mt-1 flex items-center gap-2"
            >
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setDraft(name);
                    setEditing(false);
                  }
                }}
                autoFocus
                disabled={saving}
                className="h-8 text-base"
                aria-label="Workspace name"
              />
              <Button
                type="submit"
                size="sm"
                variant="ghost"
                className="h-8 px-2"
                disabled={saving || !draft.trim()}
                aria-label="Save workspace name"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 px-2"
                onClick={() => {
                  setDraft(name);
                  setEditing(false);
                }}
                disabled={saving}
                aria-label="Cancel rename"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => renameEnabled && workspaceId && setEditing(true)}
              disabled={!renameEnabled || !workspaceId}
              className="group mt-1 inline-flex max-w-full items-center gap-1.5 text-left disabled:cursor-default"
            >
              <span className="truncate text-base font-semibold text-foreground">{name}</span>
              {renameEnabled && workspaceId ? (
                <Pencil className="h-3 w-3 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
              ) : null}
            </button>
          )}
        </div>
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setCreateOpen(true)}>
          <Plus className="h-3.5 w-3.5" />
          New workspace
        </Button>
      </div>

      <CreateWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => {
          invalidateWorkspaceLifecycle();
        }}
      />
    </>
  );
}
