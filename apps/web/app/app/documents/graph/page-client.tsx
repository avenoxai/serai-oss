"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CanvasSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { HubApiError } from "@/lib/query/api-client";
import { useDashboardQuery } from "@/lib/query/hooks";
import type { DocumentGraphView } from "@/lib/dao/documents";

const DocumentsGraphClient = dynamic(
  () => import("./documents-graph-client").then((mod) => mod.DocumentsGraphClient),
  {
    loading: () => <CanvasSkeleton />
  }
);

const SUBTITLE =
  "The note-link graph for your documents — every node and link scoped to what your access level can see. Click a note to open it; hover to highlight its links.";

const backAction = (
  <Link
    href="/documents"
    className="flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
  >
    <ArrowLeft className="h-3.5 w-3.5" /> Back to documents
  </Link>
);

function authMessage(error: unknown): string | null {
  if (!(error instanceof HubApiError)) return null;
  if (error.status === 401) return "Sign in to view the document graph.";
  if (error.status === 403) return "You do not have access to this workspace's documents.";
  return null;
}

function DocumentsGraphPending() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Document Graph" subtitle="The note-link graph for your documents." />
      <CanvasSkeleton />
    </SurfacePageSkeleton>
  );
}

export function DocumentsGraphPageClient() {
  const scope = useHubScope();
  const searchParams = useSearchParams();
  const focusDocumentId = searchParams.get("focusDocumentId") ?? undefined;
  const query = useDashboardQuery<DocumentGraphView>(
    "documents-graph",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId },
    focusDocumentId ? { focusDocumentId } : undefined
  );

  // An empty workspace disables the query without resolving its pending state. Handle scope first
  // so the graph route cannot strand a zero-workspace viewer on its canvas skeleton.
  if (!scope.workspaceId) {
    return (
      <PageHeader
        title="Document Graph"
        subtitle="The note-link graph for your documents. Workspace scope is required."
        actions={backAction}
      />
    );
  }
  if (query.isPending) return <DocumentsGraphPending />;

  const auth = authMessage(query.error);
  if (auth || query.isError || !query.data) {
    return (
      <div className="space-y-8">
        <PageHeader title="Document Graph" subtitle={SUBTITLE} actions={backAction} />
        <p className="rounded-xl border border-border bg-card shadow px-4 py-3 text-sm text-muted-foreground">
          {auth ?? (query.error instanceof Error ? query.error.message : "Document graph unavailable.")}
        </p>
      </div>
    );
  }

  const graph = query.data.data;
  const subtitle = `${graph.nodes.length} note${graph.nodes.length === 1 ? "" : "s"} · ${graph.edges.length} link${graph.edges.length === 1 ? "" : "s"}${graph.truncated ? " · showing the most-linked notes" : ""}`;

  return (
    <div className="space-y-6">
      <PageHeader title="Document Graph" subtitle={subtitle} actions={backAction} />
      <DocumentsGraphClient nodes={graph.nodes} edges={graph.edges} truncated={graph.truncated} focusId={graph.focusId} />
    </div>
  );
}
