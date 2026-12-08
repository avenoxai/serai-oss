"use client";

import { useState } from "react";
import { Building2, Plus } from "lucide-react";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui-bits/empty-state";
import { PageHeader } from "@/components/ui-bits/page-header";
import {
  SCOPE_PROJECT_COOKIE,
  SCOPE_WORKSPACE_COOKIE,
  writeScopeCookie
} from "@/lib/scope-cookies";
import { CreateWorkspaceDialog } from "./create-workspace-dialog";

export function NoWorkspaceState({ title }: { title: string }) {
  const scope = useHubScope();
  const [createOpen, setCreateOpen] = useState(false);

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader title={title} subtitle="No workspace is bound to your account. Workspace scope is required." />
      <EmptyState
        icon={Building2}
        title="Create a workspace to continue"
        description="Workspace scope is required for members, projects, and Skill Forge. Create a workspace to bind this account and provision its default project."
        action={
          <Button type="button" className="gap-1.5" onClick={() => setCreateOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            Create workspace
          </Button>
        }
      />
      <CreateWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={({ workspace }) => {
          writeScopeCookie(SCOPE_WORKSPACE_COOKIE, workspace.id);
          writeScopeCookie(SCOPE_PROJECT_COOKIE, "");
          scope.setScope({ workspaceId: workspace.id, projectId: null });
        }}
      />
    </div>
  );
}
