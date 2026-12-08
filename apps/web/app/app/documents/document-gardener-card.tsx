"use client";

import { Archive, Link2, RefreshCw, Wrench } from "lucide-react";
import type { DocumentGardenerSignal, DocumentsDashboard } from "../../../lib/dao/documents";
import { Card, CardContent, CardHeader, CardTitle } from "../../../components/ui/card";
import { StatusPill, type StatusPillTone } from "../../../components/ui-bits/status-pill";

function gardenerTone(severity: DocumentGardenerSignal["severity"]): StatusPillTone {
  if (severity === "high") return "destructive";
  if (severity === "medium") return "pending";
  if (severity === "low") return "neutral";
  return "idle";
}

function gardenerActionLabel(action: DocumentGardenerSignal["action"]): string {
  return {
    "refresh-stale": "Refresh",
    reindex: "Reindex",
    "repair-links": "Repair links",
    "suggest-related": "Related",
    "suggest-link": "Link",
    "prefer-compiled": "Compiled",
    "promote-canonical": "Canonical",
    "archive-candidate": "Archive"
  }[action];
}

function GardenerIcon({ action }: { action: DocumentGardenerSignal["action"] }) {
  if (action === "refresh-stale" || action === "reindex") return <RefreshCw className="h-3.5 w-3.5" />;
  if (action === "repair-links" || action === "suggest-link" || action === "suggest-related") return <Link2 className="h-3.5 w-3.5" />;
  if (action === "archive-candidate") return <Archive className="h-3.5 w-3.5" />;
  return <Wrench className="h-3.5 w-3.5" />;
}

export function DocumentGardenerCard({
  dashboard,
  onOpenDocument
}: {
  dashboard: DocumentsDashboard;
  onOpenDocument: (id: string) => void;
}) {
  const { summary, recommendations } = dashboard.gardener;
  return (
    <Card>
      <CardHeader className="border-b border-border py-3">
        <CardTitle className="flex items-center justify-between gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <span>Gardener</span>
          <StatusPill tone={recommendations.length > 0 ? "pending" : "healthy"}>{recommendations.length}</StatusPill>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 px-4 py-3">
        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <div className="rounded-md border border-border bg-background px-2 py-1.5">
            <div className="font-semibold text-foreground">{summary.needsReindex}</div>
            <div className="text-muted-foreground">reindex</div>
          </div>
          <div className="rounded-md border border-border bg-background px-2 py-1.5">
            <div className="font-semibold text-foreground">{summary.stale}</div>
            <div className="text-muted-foreground">stale</div>
          </div>
          <div className="rounded-md border border-border bg-background px-2 py-1.5">
            <div className="font-semibold text-foreground">{summary.unresolvedLinks}</div>
            <div className="text-muted-foreground">links</div>
          </div>
        </div>
        {recommendations.length === 0 ? (
          <p className="text-sm text-muted-foreground">No document maintenance signals.</p>
        ) : (
          <div className="space-y-2">
            {recommendations.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onOpenDocument(item.documentId)}
                className="block w-full rounded-md border border-border bg-background px-3 py-2 text-left hover:bg-muted"
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                    <GardenerIcon action={item.action} />
                    <span className="truncate">{gardenerActionLabel(item.action)}</span>
                  </span>
                  <StatusPill tone={gardenerTone(item.severity)}>{item.severity}</StatusPill>
                </div>
                <div className="truncate text-xs text-muted-foreground">{item.path ?? item.documentId}</div>
                <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{item.reason}</p>
              </button>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
