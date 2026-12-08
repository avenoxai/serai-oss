"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Hash, Network } from "lucide-react";
import { PageHeader } from "@/components/ui-bits/page-header";
import { SplitSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { HubApiError } from "@/lib/query/api-client";
import { useDashboardQuery } from "@/lib/query/hooks";
import { resolveDocumentByPath } from "@/lib/document-resolve";
import type { DocumentsDashboard } from "@/lib/dao/documents";
import { DocumentsBrowser } from "./documents-browser";

const SUBTITLE =
  "Browse, search, and author the markdown your agents read and write — every document scoped to what your access level can see. Backlinks and provenance show who wrote what, in which run, and how fresh it is.";

function authMessage(error: unknown): string | null {
  if (!(error instanceof HubApiError)) return null;
  if (error.status === 401) return "Sign in to view documents.";
  if (error.status === 403) return "You do not have access to this workspace's documents.";
  return null;
}

function DocumentsPending() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Documents" subtitle="Revision-tracked docs the hub serves to agents and humans alike." />
      <SplitSkeleton />
    </SurfacePageSkeleton>
  );
}

export function DocumentsPageClient() {
  const scope = useHubScope();
  const searchParams = useSearchParams();
  const path = searchParams.get("path") ?? undefined;
  const tag = searchParams.get("tag") ?? undefined;
  const status = searchParams.get("status");
  const query = useDashboardQuery<DocumentsDashboard>(
    "documents",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId },
    status ? { status } : undefined
  );

  // An empty workspace disables the dashboard query, leaving it pending forever. Resolve that
  // state before the loading branch so zero-workspace viewers do not get a permanent skeleton.
  if (!scope.workspaceId) {
    return (
      <PageHeader
        title="Documents"
        subtitle="Revision-tracked docs the hub serves to agents and humans alike. Workspace scope is required."
      />
    );
  }
  if (query.isPending) return <DocumentsPending />;

  const auth = authMessage(query.error);
  if (auth || query.isError || !query.data) {
    return (
      <div className="space-y-8">
        <PageHeader title="Documents" subtitle={SUBTITLE} />
        <p className="rounded-xl border border-border bg-card shadow px-4 py-3 text-sm text-muted-foreground">
          {auth ?? (query.error instanceof Error ? query.error.message : "Documents unavailable.")}
        </p>
      </div>
    );
  }

  const dashboard = query.data.data;
  const initialSelectedId = path ? resolveDocumentByPath(dashboard.documents, path)?.id : undefined;
  const graphHref = initialSelectedId ? `/documents/graph?focusDocumentId=${encodeURIComponent(initialSelectedId)}` : "/documents/graph";
  const headerActions = (
    <div className="flex items-center gap-2">
      <Link
        href="/documents/tags"
        className="flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
      >
        <Hash className="h-3.5 w-3.5" /> Tags
      </Link>
      <Link
        href={graphHref}
        className="flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
      >
        <Network className="h-3.5 w-3.5" /> Graph view
      </Link>
    </div>
  );

  return (
    <div className="space-y-6">
      <PageHeader title="Documents" subtitle={SUBTITLE} actions={headerActions} />
      {/* Cached scope switches must retire the old reader, draft and in-flight callbacks too. */}
      <DocumentsBrowser
        key={JSON.stringify([dashboard.workspaceId, dashboard.projectId ?? null])}
        dashboard={dashboard}
        initialSelectedId={initialSelectedId}
        initialPath={path}
        initialTag={tag}
      />
    </div>
  );
}
