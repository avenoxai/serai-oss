"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { hubKeys } from "@/lib/query/keys";
import { Loader2, Plus } from "lucide-react";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ShellProject } from "@/components/app-shell/shell-projects-context";

/**
 * Project creation dialog. Single source of truth for the create-project flow —
 * reused by the Projects page and the topbar project picker so the API contract,
 * validation, and toast copy stay identical across surfaces. The new project is
 * created under the caller's active workspace (the API resolves scope from the
 * request cookies). Callers own post-create behavior via `onCreated`.
 */
export function CreateProjectDialog({
  open,
  onOpenChange,
  onCreated
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (project: ShellProject) => void;
}) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [pendingRequest, setPendingRequest] = useState<symbol | null>(null);
  const requestRef = useRef<symbol | null>(null);
  const sessionRef = useRef({ open, workspaceId: scope.workspaceId, projectId: scope.projectId });
  // A reopened dialog or a different scope is a new owner, including scope A → B → A.
  // Check during render so a response cannot beat the scope-change effect.
  if (sessionRef.current.open !== open || sessionRef.current.workspaceId !== scope.workspaceId
    || sessionRef.current.projectId !== scope.projectId) {
    requestRef.current = null;
    sessionRef.current = { open, workspaceId: scope.workspaceId, projectId: scope.projectId };
  }
  const submitting = pendingRequest !== null && pendingRequest === requestRef.current;

  useEffect(() => () => { requestRef.current = null; }, []);

  const handleOpenChange = useCallback((next: boolean) => {
    // Radix Escape, overlay and close-button dismissal all arrive here, even while
    // the form's Cancel button is disabled. Relinquish ownership immediately.
    if (!next) {
      requestRef.current = null;
      sessionRef.current.open = false;
    }
    onOpenChange(next);
  }, [onOpenChange]);

  useEffect(() => {
    if (!open) {
      setName("");
    }
  }, [open]);

  const submit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const trimmed = name.trim();
      if (!trimmed || !sessionRef.current.open || requestRef.current) return;
      const request = Symbol("create request");
      requestRef.current = request;
      setPendingRequest(request);
      const isCurrent = () => requestRef.current === request;
      try {
        const response = await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed })
        });
        const payload = (await response.json().catch(() => ({}))) as { data?: { project?: ShellProject }; error?: string };
        if (!response.ok || !payload.data?.project) {
          if (!isCurrent()) return;
          void showErrorToast("Could not create project", { description: payload.error ?? "Try again." });
          return;
        }
        // Dismissal does not cancel server creation. Refresh its originating cache
        // and report the created name, but never navigate/close a newer dialog.
        void queryClient.invalidateQueries({ queryKey: hubKeys.shell(scope.workspaceId) });
        void queryClient.invalidateQueries({
          queryKey: hubKeys.dashboard({ workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }, "projects")
        });
        void showSuccessToast("Project created", { description: `${trimmed} · Stable id ${payload.data.project.id.slice(0, 8)}…` });
        if (!isCurrent()) return;
        onCreated(payload.data.project);
        onOpenChange(false);
      } catch {
        if (!isCurrent()) return;
        void showErrorToast("Network error", { description: "Could not reach the hub." });
      } finally {
        if (isCurrent()) {
          requestRef.current = null;
          setPendingRequest(null);
        }
      }
    },
    [name, onCreated, onOpenChange, queryClient, scope.workspaceId, scope.projectId]
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            A scoped envelope for receipts, skills, and context. Pick a display name — Serai derives
            a slug and a stable id you cannot accidentally break by renaming.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="new-project-name" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Display name
            </label>
            <Input
              id="new-project-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Pipeline Migration"
              autoFocus
              disabled={submitting}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting || !name.trim()} className="gap-1.5">
              {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
