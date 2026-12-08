"use client";

import { ArrowUpRight, CornerDownRight, Hash, Unlink } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * A resolved-or-not outgoing link parsed from a document's body.
 * A link is "resolved" when `toDocumentId` is present; without it the target
 * path did not map to a document the viewer can open (dangling/unresolved).
 */
export type OutgoingLink = {
  toDocumentId?: string;
  toPath: string;
  label?: string;
  title?: string;
  kind: "wiki" | "markdown";
  anchor?: string;
  embedded?: boolean;
};

/** A dangling link the resolver could not bind to a document. */
export type UnresolvedLink = {
  toPath: string;
  label?: string;
  kind: "wiki" | "markdown";
  resolutionReason?: string;
};

function linkText(link: { title?: string; label?: string; toPath: string }): string {
  return link.title || link.label || link.toPath;
}

/**
 * Outgoing links sidebar card — mirrors the Backlinks card idiom: an icon +
 * count title, hover rows with a foreground display title over a mono path.
 * Resolved rows (with `toDocumentId`) are clickable buttons; unresolved-shaped
 * rows render as inert muted divs so they get no navigation handler.
 */
export function OutgoingLinksCard({
  links,
  onOpenDocument
}: {
  links: OutgoingLink[];
  onOpenDocument: (documentId: string) => void;
}) {
  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <ArrowUpRight className="h-3.5 w-3.5" /> Links · {links.length}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-1">
        {links.length === 0 && <p className="text-sm text-muted-foreground">No outgoing links.</p>}
        {links.map((link, index) => {
          const display = linkText(link);
          const meta = (
            <>
              <div className="flex items-center gap-1.5">
                {link.embedded && <CornerDownRight className="h-3 w-3 shrink-0 text-muted-foreground" />}
                <span className="truncate text-sm text-foreground">{display}</span>
                {link.anchor && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-muted-foreground">
                    <Hash className="h-3 w-3" />
                    {link.anchor}
                  </span>
                )}
              </div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">{link.toPath}</div>
            </>
          );
          const rowKey = `${link.toPath}#${link.anchor ?? ""}-${index}`;
          if (link.toDocumentId) {
            const documentId = link.toDocumentId;
            return (
              <button
                key={rowKey}
                type="button"
                onClick={() => onOpenDocument(documentId)}
                className="block w-full rounded px-1.5 py-1 text-left hover:bg-muted"
              >
                {meta}
              </button>
            );
          }
          return (
            <div
              key={rowKey}
              className="block w-full cursor-default rounded px-1.5 py-1 text-left opacity-70"
            >
              {meta}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

/**
 * Dangling-link card — renders nothing when there are no unresolved links, so
 * the sidebar only surfaces it when a document actually has broken targets.
 * Rows are non-navigable; the resolver's reason rides along as a title tooltip.
 */
export function UnresolvedLinksCard({ links }: { links: UnresolvedLink[] }) {
  if (links.length === 0) return null;
  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <Unlink className="h-3.5 w-3.5" /> Unresolved · {links.length}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-1">
        {links.map((link, index) => (
          <div
            key={`${link.toPath}-${index}`}
            title={link.resolutionReason}
            className={cn("block w-full cursor-default rounded px-1.5 py-1 text-left")}
          >
            <div className="truncate text-sm text-muted-foreground">{link.label || link.toPath}</div>
            <div className="truncate font-mono text-[11px] text-muted-foreground/70">{link.toPath}</div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
