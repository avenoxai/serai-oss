"use client";

import Link from "next/link";
import { ArrowLeft, Hash } from "lucide-react";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { HubApiError } from "@/lib/query/api-client";
import { useDashboardQuery } from "@/lib/query/hooks";
import type { DocumentTagCount } from "@/lib/dao/documents";

const SUBTITLE =
  "Every frontmatter tag across the documents you can see, with how many notes carry it. Open a tag to filter the library to exactly those notes.";

const backAction = (
  <Link
    href="/documents"
    className="flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
  >
    <ArrowLeft className="h-3.5 w-3.5" /> Documents
  </Link>
);

function authMessage(error: unknown): string | null {
  if (!(error instanceof HubApiError)) return null;
  if (error.status === 401) return "Sign in to view tags.";
  if (error.status === 403) return "You do not have access to this workspace's documents.";
  return null;
}

function TagsPending() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Tags" subtitle="Frontmatter tags across the documents you can see." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

export function DocumentTagsPageClient() {
  const scope = useHubScope();
  const query = useDashboardQuery<{ tags: DocumentTagCount[] }>("documents-tags", {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  });

  // useDashboardQuery stays pending while disabled for an empty workspace. Surface the missing
  // scope explicitly instead of leaving the tag index on an infinite loading skeleton.
  if (!scope.workspaceId) {
    return (
      <PageHeader
        title="Tags"
        subtitle="Frontmatter tags across the documents you can see. Workspace scope is required."
        actions={backAction}
      />
    );
  }
  if (query.isPending) return <TagsPending />;

  const auth = authMessage(query.error);
  if (auth || query.isError || !query.data) {
    return (
      <div className="space-y-8">
        <PageHeader title="Tags" subtitle={SUBTITLE} actions={backAction} />
        <p className="rounded-xl border border-border bg-card shadow px-4 py-3 text-sm text-muted-foreground">
          {auth ?? (query.error instanceof Error ? query.error.message : "Tags unavailable.")}
        </p>
      </div>
    );
  }

  const result = query.data.data;

  return (
    <div className="space-y-6">
      <PageHeader title="Tags" subtitle={SUBTITLE} actions={backAction} />
      {result.tags.length === 0 ? (
        <p className="rounded-xl border border-border bg-card shadow px-4 py-3 text-sm text-muted-foreground">
          No tags yet — add a <code className="font-mono">tags:</code> list to a note's frontmatter and they'll appear here.
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {result.tags.map(({ tag, count }) => (
            <Link
              key={tag}
              href={`/documents?tag=${encodeURIComponent(tag)}`}
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-sm text-foreground hover:bg-muted"
            >
              <Hash className="h-3.5 w-3.5 text-muted-foreground" />
              {tag}
              <span className="ml-0.5 rounded-full bg-muted px-1.5 text-[11px] tabular-nums text-muted-foreground">{count}</span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
