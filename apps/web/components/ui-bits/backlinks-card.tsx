import { Link2 } from "lucide-react";
import type { DocumentBacklink } from "@serai/core";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

// Oversight panel: notes that link TO the open document (audience-gated upstream). Each row opens the
// linking note. Presentational — the parent supplies the gated backlinks and the navigation handler.
export function BacklinksCard({
  backlinks,
  onOpenDocument
}: {
  backlinks: DocumentBacklink[];
  onOpenDocument: (documentId: string) => void;
}) {
  return (
    <Card>
      <CardHeader className="py-3">
        <CardTitle className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <Link2 className="h-3.5 w-3.5" /> Backlinks · {backlinks.length}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-1">
        {backlinks.length === 0 && <p className="text-sm text-muted-foreground">No inbound links.</p>}
        {backlinks.map((backlink) => (
          <button
            key={backlink.fromDocumentId}
            type="button"
            onClick={() => onOpenDocument(backlink.fromDocumentId)}
            className="block w-full rounded px-1.5 py-1 text-left hover:bg-muted"
          >
            <div className="truncate text-sm text-foreground">{backlink.fromTitle}</div>
            <div className="truncate font-mono text-[11px] text-muted-foreground">{backlink.fromPath}</div>
          </button>
        ))}
      </CardContent>
    </Card>
  );
}
