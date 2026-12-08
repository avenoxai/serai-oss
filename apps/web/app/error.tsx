"use client";

import { useEffect } from "react";
import { AlertTriangle, RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { logClientError } from "@/lib/client-error-log";

// Top-level (non-hub) error boundary. Catches render-time throws from routes that sit OUTSIDE the
// hub's own boundary (app/app/error.tsx) — notably the marketing landing and /login — and renders a
// branded, recoverable page instead of falling straight through to the bare global-error fallback.
// Throws from the root layout itself still escalate to app/global-error.tsx (its parent).
export default function AppError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    logClientError("App route error", error);
  }, [error]);

  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center gap-4 bg-background px-6 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
        <AlertTriangle className="h-6 w-6" />
      </span>
      <div className="space-y-1.5">
        <h2 className="text-lg font-semibold text-foreground">Something went wrong</h2>
        <p className="max-w-md text-sm text-muted-foreground">
          This page failed to render. Retrying often clears it.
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
