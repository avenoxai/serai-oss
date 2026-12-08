import type { DocumentProvenance } from "@serai/core";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusPill } from "@/components/ui-bits/status-pill";

// Freshness pill tone/label for a document's provenance: stale notes show their age in days.
export function freshnessTone(provenance?: DocumentProvenance): { tone: "healthy" | "pending"; label: string } {
  if (provenance?.isStale) return { tone: "pending", label: `stale · ${Math.round(provenance.ageDays)}d` };
  return { tone: "healthy", label: "fresh" };
}

// Oversight panel: who authored the open document, in which surface/run, at what version, and how
// fresh it is. Pure/presentational — the parent supplies the gated provenance (or undefined).
export function ProvenanceCard({ provenance }: { provenance?: DocumentProvenance }) {
  const freshness = freshnessTone(provenance);
  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Provenance
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {!provenance && <p className="text-muted-foreground">—</p>}
        {provenance && (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusPill tone={freshness.tone} withDot>
                {freshness.label}
              </StatusPill>
              {provenance.needsReindex && <StatusPill tone="external">needs reindex</StatusPill>}
            </div>
            <dl className="space-y-1 text-[12px]">
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Author</dt>
                <dd className="truncate text-right text-foreground">
                  {provenance.authoringActorDisplayName ?? provenance.authoringActorId ?? "unknown"}
                </dd>
              </div>
              {provenance.authoringSurface && (
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Surface</dt>
                  <dd className="text-right text-foreground">{provenance.authoringSurface}</dd>
                </div>
              )}
              {provenance.sessionId && (
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Run</dt>
                  <dd className="truncate text-right font-mono text-[11px] text-foreground">{provenance.sessionId}</dd>
                </div>
              )}
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Version</dt>
                <dd className="text-right text-foreground">v{provenance.version}</dd>
              </div>
            </dl>
          </>
        )}
      </CardContent>
    </Card>
  );
}
