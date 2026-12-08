"use client";

import { useEffect, useMemo, useState } from "react";
import type { WorklogEntryKind, WorklogEntryRefs } from "@serai/core";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { WorklogDashboard, WorklogTimelineEntry } from "@/lib/dao/worklog";
import WorklogLoading from "./loading";

type WorklogFacet = "all" | WorklogEntryKind;

const FACETS: readonly WorklogFacet[] = ["all", "decision", "milestone", "direction"];
const PAGE_STEP = 50;
const PAGE_CAP = 200;

const kindTone: Record<WorklogEntryKind, StatusPillTone> = {
  decision: "write",
  milestone: "healthy",
  direction: "external"
};

function worklogUrl(scope: { workspaceId: string; projectId?: string | null }, facet: WorklogFacet, limit: number): string {
  const params = new URLSearchParams({ workspaceId: scope.workspaceId, limit: String(limit) });
  if (scope.projectId) params.set("projectId", scope.projectId);
  if (facet !== "all") params.set("kind", facet);
  return `/api/worklog?${params.toString()}`;
}

function refGroups(refs: WorklogEntryRefs | undefined): Array<{ label: string; values: string[]; link?: boolean }> {
  if (!refs) return [];
  return [
    { label: "receipt", values: refs.receiptIds ?? [] },
    { label: "commit", values: refs.commits ?? [] },
    { label: "doc", values: refs.docs ?? [] },
    { label: "task", values: refs.tasks ?? [] },
    { label: "link", values: refs.links ?? [], link: true }
  ].filter((group) => group.values.length > 0);
}

function WorklogRefs({ refs }: { refs?: WorklogEntryRefs }) {
  const groups = refGroups(refs);
  if (groups.length === 0) return <span className="text-xs text-muted-foreground">None</span>;
  return (
    <div className="flex max-w-[280px] flex-wrap gap-1.5">
      {groups.flatMap((group) =>
        group.values.map((value) =>
          group.link ? (
            <a
              key={`${group.label}:${value}`}
              href={value}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-[11px] text-primary underline-offset-2 hover:underline"
            >
              {value}
            </a>
          ) : (
            <code key={`${group.label}:${value}`} className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {group.label}:{value}
            </code>
          )
        )
      )}
    </div>
  );
}

function WorklogRow({ entry }: { entry: WorklogTimelineEntry }) {
  return (
    <TableRow>
      <TableCell>
        <StatusPill tone={kindTone[entry.kind]}>{entry.kind}</StatusPill>
      </TableCell>
      <TableCell>
        <div className="flex max-w-[460px] flex-col gap-1">
          <span className="font-medium">{entry.title}</span>
          <span className="line-clamp-2 text-xs text-muted-foreground">{entry.summary}</span>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex flex-col gap-0.5 text-xs">
          <span>{entry.actorLabel}</span>
          <span className="font-mono text-muted-foreground">{entry.surface}</span>
        </div>
      </TableCell>
      <TableCell>
        <Badge variant="outline" className="text-[10px]">{entry.scope}</Badge>
      </TableCell>
      <TableCell>
        <WorklogRefs refs={entry.refs} />
      </TableCell>
      <TableCell className="text-right font-mono text-[11px] text-muted-foreground" title={entry.recordedAt}>
        {entry.relativeAge}
      </TableCell>
    </TableRow>
  );
}

export function WorklogPageView({
  dashboard,
  facet,
  limit,
  onFacetChange,
  onLoadMore
}: {
  dashboard: WorklogDashboard;
  facet: WorklogFacet;
  limit: number;
  onFacetChange: (facet: WorklogFacet) => void;
  onLoadMore: () => void;
}) {
  const visibleCount = dashboard.entries.length;
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Worklog"
        subtitle="Recent decisions, milestones, and direction changes."
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/30 p-1" aria-label="Worklog kinds">
          {FACETS.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => onFacetChange(id)}
              aria-pressed={facet === id}
              className={`rounded-md px-3 py-1.5 text-sm font-medium capitalize transition-colors ${
                facet === id ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {id}
            </button>
          ))}
        </div>
        <Badge variant="outline" className="text-xs">
          {dashboard.total} {dashboard.total === 1 ? "entry" : "entries"}
        </Badge>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="text-base">Direction timeline</CardTitle>
            {dashboard.hasMore ? (
              <p className="text-xs text-muted-foreground">
                Showing {visibleCount} of {dashboard.total} entries.
              </p>
            ) : null}
          </div>
          <Badge variant="outline" className="text-[10px]">limit {dashboard.limit}</Badge>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Kind</TableHead>
                <TableHead>Entry</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Refs</TableHead>
                <TableHead className="text-right">Age</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {dashboard.entries.length ? (
                dashboard.entries.map((entry) => <WorklogRow key={entry.id} entry={entry} />)
              ) : (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                    The worklog captures decisions, milestones, and direction changes. Add one with <code>hub log</code>.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {dashboard.hasMore && limit < PAGE_CAP ? (
            <div className="mt-4 flex justify-center">
              <Button type="button" variant="outline" onClick={onLoadMore}>
                Load more
              </Button>
            </div>
          ) : null}
          {dashboard.hasMore && limit >= PAGE_CAP ? (
            <div className="mt-4 space-y-2 rounded-md border border-dashed border-border p-3">
              <p className="text-xs text-muted-foreground">
                Newest 200 entries shown. Older worklog history is not available on this page; query it by timestamp with the CLI.
              </p>
              <CopyCommand command="hub worklog --since <ISO timestamp> --json" label="Older history" />
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

export function WorklogPageClient() {
  const scope = useHubScope();
  const [facet, setFacet] = useState<WorklogFacet>("all");
  const [limit, setLimit] = useState(PAGE_STEP);
  const [loaded, setLoaded] = useState<{ selectionKey: string; dashboard: WorklogDashboard } | null>(null);
  const [loadError, setLoadError] = useState<{ selectionKey: string; message: string } | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  // Keep results attached to the scope and kind that produced them, including the
  // first render before the next effect runs. Paging may retain the same selection.
  const selectionKey = JSON.stringify([scope.workspaceId, scope.projectId || null, facet]);
  const dashboard = loaded?.selectionKey === selectionKey ? loaded.dashboard : null;
  const error = loadError?.selectionKey === selectionKey ? loadError.message : null;

  const requestUrl = useMemo(() => {
    if (!scope.workspaceId) return null;
    return worklogUrl({ workspaceId: scope.workspaceId, projectId: scope.projectId }, facet, limit);
  }, [facet, limit, scope.projectId, scope.workspaceId]);

  useEffect(() => {
    if (!requestUrl) return;
    let cancelled = false;
    setIsLoading(true);
    setLoadError(null);
    fetch(requestUrl)
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : "Failed to load worklog.");
        return body as WorklogDashboard;
      })
      .then((body) => {
        if (!cancelled) setLoaded({ selectionKey, dashboard: body });
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError({ selectionKey, message: err instanceof Error ? err.message : "Failed to load worklog." });
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [requestUrl, selectionKey]);

  if (!scope.workspaceId) return <PageHeader title="Worklog" subtitle="Workspace scope is required." />;
  if (isLoading && !dashboard) return <WorklogLoading />;
  if (error) {
    return (
      <div className="space-y-6">
        <PageHeader title="Worklog" subtitle="Recent decisions, milestones, and direction changes." />
        <DataStatePanel state={dataStateFromErrorMessage(error)} />
      </div>
    );
  }
  if (!dashboard) return <WorklogLoading />;

  return (
    <WorklogPageView
      dashboard={dashboard}
      facet={facet}
      limit={limit}
      onFacetChange={(next) => {
        setFacet(next);
        setLimit(PAGE_STEP);
      }}
      onLoadMore={() => setLimit((current) => Math.min(PAGE_CAP, current + PAGE_STEP))}
    />
  );
}
