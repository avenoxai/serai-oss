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

/** Shape the hub returns on a successful `POST /api/workspaces`. */
export interface CreatedWorkspace {
  workspace: { id: string; name: string };
  defaultProject?: { id: string };
}

/**
 * Workspace creation dialog. The single source of truth for the create-workspace
 * flow — reused by the workspace overview panel and the sidebar switcher so neither
 * surface forks the API contract or the toast copy. Callers own what happens after
 * `onCreated` (invalidate, switch scope, etc.).
 */
export function CreateWorkspaceDialog({
  open,
  onOpenChange,
  onCreated
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (result: CreatedWorkspace) => void;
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
        const response = await fetch("/api/workspaces", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed })
        });
        const payload = (await response.json().catch(() => ({}))) as {
          data?: { workspace?: { id: string; name: string }; defaultProject?: { id: string } };
          error?: string;
        };
        if (!response.ok || !payload.data?.workspace) {
          if (!isCurrent()) return;
          void showErrorToast("Could not create workspace", {
            description: payload.error ?? "Try again in a moment."
          });
          return;
        }
        // Dismissal does not cancel server creation. Refresh its originating cache
        // and report the created name, but never navigate/close a newer dialog.
        void queryClient.invalidateQueries({ queryKey: hubKeys.shell() });
        void showSuccessToast("Workspace created", {
          description: `${trimmed} · Stable id ${payload.data.workspace.id.slice(0, 8)}… · default project provisioned.`
        });
        if (!isCurrent()) return;
        onCreated({ workspace: payload.data.workspace, defaultProject: payload.data.defaultProject });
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
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>
            Workspaces own seats, projects, keys, and policy. A "Default Project" is provisioned
            automatically so agents can land in scope on day one.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="new-workspace-name" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Display name
            </label>
            <Input
              id="new-workspace-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Northwind Workspace"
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
              Create workspace
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
