"use client";

import { useEffect } from "react";
import { AlertTriangle, RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { logClientError } from "@/lib/client-error-log";

// Segment-level error boundary for the whole hub. Because it sits beside app/app/layout.tsx,
// it renders *inside* the AppShell — the sidebar and workspace switcher stay put and only the
// page body is replaced with a recoverable notice, instead of Next's bare white "Application
// error: a server-side exception has occurred" page. This catches any render-time throw a page
// (DAO, RSC boundary violation, unexpected data shape, auth-wall error) can produce without
// taking down the entire shell. Root-cause fixes still belong in the pages; this is the net.
export default function HubError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Log for diagnosis: a fixed line plus the error's class name and the digest, which
    // correlates with the server logs. The message and the stack are not written to the console.
    logClientError("Hub page error", error);
  }, [error]);

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col items-center gap-4 py-20 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
        <AlertTriangle className="h-6 w-6" />
      </span>
      <div className="space-y-1.5">
        <h2 className="text-lg font-semibold text-foreground">This page hit a snag</h2>
        <p className="text-sm text-muted-foreground">
          Something failed while rendering this view. The rest of the hub is still working —
          retry, or pick another page from the sidebar.
        </p>
        {error.digest && (
          <p className="font-mono text-[11px] text-muted-foreground">ref: {error.digest}</p>
        )}
      </div>
      <Button onClick={reset} variant="outline" size="sm">
        <RefreshCcw className="h-4 w-4" />
        Try again
      </Button>
    </div>
  );
}
