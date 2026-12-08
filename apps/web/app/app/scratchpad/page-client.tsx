"use client";

import { useState } from "react";
import { CircleDot, Lightbulb, NotebookPen, Sparkles, TriangleAlert } from "lucide-react";
import type { ScratchpadListStatus, ScratchpadNoteFace, ScratchpadNoteKind } from "@serai/core";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { ScratchpadDashboard } from "@/lib/dao/scratchpad";
import { useScratchpadDashboardQuery } from "@/lib/query/scratchpad";
import ScratchpadLoading from "./loading";

export const STATUS_FACETS: readonly ScratchpadListStatus[] = ["active", "all", "open", "triaged", "resolved", "wontfix"];

/** Facet -> request param. "active" is the server-side default, so it is sent as an
 * absent param rather than a redundant one; every other facet must reach the query. */
export function scratchpadStatusParam(facet: ScratchpadListStatus): ScratchpadListStatus | undefined {
  return facet === "active" ? undefined : facet;
}

export type KindFacet = "all" | ScratchpadNoteKind;
export type FaceFacet = "all" | ScratchpadNoteFace;
export const KIND_FACETS: readonly KindFacet[] = ["all", "friction", "bug", "improvement", "idea", "praise"];
export const FACE_FACETS: readonly FaceFacet[] = ["all", "scratchpad", "tool-issue", "harness-report"];
export const LABEL_FACETS = [
  "optimization",
  "performance",
  "reliability",
  "ux",
  "dx",
  "docs",
  "security",
  "tooling",
  "integration",
  "operator-experience"
] as const;
export type LabelFacet = "all" | (typeof LABEL_FACETS)[number];

const kindTone: Record<ScratchpadNoteKind, StatusPillTone> = {
  friction: "external",
  bug: "destructive",
  improvement: "pending",
  idea: "neutral",
  praise: "healthy"
};
const statusTone: Record<string, StatusPillTone> = {
  open: "pending",
  triaged: "neutral",
  resolved: "healthy",
  wontfix: "neutral"
};
const severityTone: Record<string, StatusPillTone> = {
  high: "destructive",
  medium: "pending",
  low: "neutral"
};

function shortDate(iso: string): string {
  return new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(iso));
}

function filterButtonClass(selected: boolean): string {
  return `rounded-md px-3 py-1.5 text-sm font-medium capitalize transition-colors ${
    selected ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
  }`;
}

export function ScratchpadPageView({
  dashboard,
  kindFacet,
  faceFacet,
  labelFacet,
  statusFacet = "active",
  onStatusFacetChange = () => undefined,
  onKindFacetChange,
  onFaceFacetChange,
  onLabelFacetChange
}: {
  dashboard: ScratchpadDashboard;
  kindFacet: KindFacet;
  faceFacet: FaceFacet;
  labelFacet: LabelFacet;
  statusFacet?: ScratchpadListStatus;
  onStatusFacetChange?: (facet: ScratchpadListStatus) => void;
  onKindFacetChange: (facet: KindFacet) => void;
  onFaceFacetChange: (facet: FaceFacet) => void;
  onLabelFacetChange: (facet: LabelFacet) => void;
}) {
  const groups = dashboard.groups.filter(({ canonical }) =>
    (kindFacet === "all" || canonical.kind === kindFacet)
    && (faceFacet === "all" || canonical.face === faceFacet)
    && (labelFacet === "all" || canonical.labels.includes(labelFacet))
  );

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Scratchpad"
        subtitle="Active findings need attention. Resolved and wontfix findings automatically leave the active queue; their history remains available under All or their status."
      />

      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-4">
        <StatTile icon={NotebookPen} label="Canonical findings" value={String(dashboard.stats.total)} caption={dashboard.source} />
        <StatTile icon={CircleDot} label="Open" value={String(dashboard.stats.open)} caption="Awaiting triage" />
        <StatTile icon={Sparkles} label="Occurrences" value={String(dashboard.stats.occurrences)} caption="Including folded duplicates" />
        <StatTile icon={TriangleAlert} label="Friction" value={String(dashboard.stats.byKind.friction)} caption="Workflow drag" />
        <StatTile icon={TriangleAlert} label="Bugs" value={String(dashboard.stats.byKind.bug)} caption="Broken behavior" />
        <StatTile icon={Lightbulb} label="Improvements" value={String(dashboard.stats.byKind.improvement)} caption="Concrete upgrades" />
        <StatTile icon={Lightbulb} label="Ideas" value={String(dashboard.stats.byKind.idea)} caption="Exploration candidates" />
        <StatTile icon={Sparkles} label="Praise" value={String(dashboard.stats.byKind.praise)} caption="Working well" />
      </section>

      <div className="space-y-2">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/30 p-1" aria-label="Finding status">
          {STATUS_FACETS.map((id) => (
            <button key={id} type="button" onClick={() => onStatusFacetChange(id)} aria-pressed={statusFacet === id} className={filterButtonClass(statusFacet === id)}>
              {id}
            </button>
          ))}
        </div>
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/30 p-1" aria-label="Note kinds">
          {KIND_FACETS.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => onKindFacetChange(id)}
              aria-pressed={kindFacet === id}
              className={filterButtonClass(kindFacet === id)}
            >
              {id}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/30 p-1" aria-label="Intake faces">
          {FACE_FACETS.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => onFaceFacetChange(id)}
              aria-pressed={faceFacet === id}
              className={filterButtonClass(faceFacet === id)}
            >
              {id}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/30 p-1" aria-label="Labels">
          {(["all", ...LABEL_FACETS] as const).map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => onLabelFacetChange(id)}
              aria-pressed={labelFacet === id}
              className={filterButtonClass(labelFacet === id)}
            >
              {id}
            </button>
          ))}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Canonical groups</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Finding</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Face</TableHead>
                <TableHead>Occurrences</TableHead>
                <TableHead>Reporters</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>First / last seen</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groups.length ? groups.map(({ canonical: note, duplicates }) => (
                <TableRow key={note.id}>
                  <TableCell>
                    <div className="flex max-w-[420px] flex-col gap-1.5">
                      <span className="font-medium">{note.title}</span>
                      {note.area && <code className="text-[11px] text-muted-foreground">area: {note.area}</code>}
                      {note.labels.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {note.labels.map((label) => <StatusPill key={label} tone="neutral">{label}</StatusPill>)}
                        </div>
                      )}
                      {duplicates.length > 0 && (
                        <details className="rounded-md border border-dashed px-2 py-1 text-xs text-muted-foreground">
                          <summary className="cursor-pointer font-medium text-foreground">
                            {duplicates.length} folded duplicate {duplicates.length === 1 ? "record" : "records"}
                          </summary>
                          <ul className="mt-2 space-y-1.5">
                            {duplicates.map((duplicate) => (
                              <li key={duplicate.id} className="border-l-2 pl-2">
                                <span className="block text-foreground">{duplicate.title}</span>
                                <span>{duplicate.occurrenceCount} occurrence{duplicate.occurrenceCount === 1 ? "" : "s"} · {duplicate.reporterSurfaces.join(", ")}</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-1">
                      <StatusPill tone={kindTone[note.kind] ?? "neutral"}>{note.kind}</StatusPill>
                      {note.severity && <StatusPill tone={severityTone[note.severity] ?? "neutral"}>{note.severity}</StatusPill>}
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusPill tone="neutral">{note.face}</StatusPill>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col">
                      <span className="font-mono text-sm font-semibold">{note.occurrenceCount}</span>
                      <span className="text-[11px] text-muted-foreground">reports</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex min-w-28 flex-col text-xs">
                      <span>{note.reporterActorIds.length} reporter{note.reporterActorIds.length === 1 ? "" : "s"}</span>
                      <span className="text-muted-foreground">{note.reporterSurfaces.join(", ")}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <StatusPill tone={statusTone[note.status] ?? "neutral"} withDot>{note.status}</StatusPill>
                  </TableCell>
                  <TableCell className="font-mono text-[11px] text-muted-foreground">
                    <div title={note.firstSeenAt}>First {shortDate(note.firstSeenAt)}</div>
                    <div title={note.lastSeenAt}>Last {shortDate(note.lastSeenAt)}</div>
                  </TableCell>
                </TableRow>
              )) : (
                <TableRow>
                  <TableCell colSpan={7} className="text-sm text-muted-foreground">
                    No canonical scratchpad groups match the selected kind, face, and label facets.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

export function ScratchpadPageClient() {
  const scope = useHubScope();
  const [statusFacet, setStatusFacet] = useState<ScratchpadListStatus>("active");
  const [kindFacet, setKindFacet] = useState<KindFacet>("all");
  const [faceFacet, setFaceFacet] = useState<FaceFacet>("all");
  const [labelFacet, setLabelFacet] = useState<LabelFacet>("all");
  const query = useScratchpadDashboardQuery<ScratchpadDashboard>({
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  }, {
    status: scratchpadStatusParam(statusFacet),
    kind: kindFacet === "all" ? undefined : kindFacet,
    face: faceFacet === "all" ? undefined : faceFacet,
    labels: labelFacet === "all" ? undefined : labelFacet
  });

  if (!scope.workspaceId) return <PageHeader title="Scratchpad" subtitle="Workspace scope is required." />;
  if (query.isPending) return <ScratchpadLoading />;
  if (query.isError) {
    return (
      <div className="space-y-6">
        <PageHeader title="Scratchpad" subtitle="Durable, recurrence-aware hub feedback." />
        <DataStatePanel state={dataStateFromErrorMessage(query.error.message)} />
      </div>
    );
  }

  return (
    <ScratchpadPageView
      dashboard={query.data.data}
      statusFacet={statusFacet}
      onStatusFacetChange={setStatusFacet}
      kindFacet={kindFacet}
      faceFacet={faceFacet}
      labelFacet={labelFacet}
      onKindFacetChange={setKindFacet}
      onFaceFacetChange={setFaceFacet}
      onLabelFacetChange={setLabelFacet}
    />
  );
}
