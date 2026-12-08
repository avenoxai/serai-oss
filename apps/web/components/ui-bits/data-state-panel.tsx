"use client";

import { AlertTriangle, LockKeyhole, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { DataState } from "@/lib/data-state";

function iconFor(kind: DataState["kind"]) {
  if (kind === "unauthorized") return LockKeyhole;
  if (kind === "forbidden") return ShieldAlert;
  return AlertTriangle;
}

export function DataStatePanel({
  state,
  title = "Data unavailable",
  actionLabel = "Try again",
  actionHref
}: {
  state: DataState;
  title?: string;
  actionLabel?: string;
  actionHref?: string;
}) {
  const Icon = iconFor(state.kind);
  return (
    <Card className="flex items-start gap-3 border-amber-200 bg-amber-50/70 p-4 text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-100">
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 space-y-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        <p className="text-sm">{state.message}</p>
        {state.details && state.details !== state.message ? (
          <p className="text-xs text-amber-900/80 dark:text-amber-100/70">{state.details}</p>
        ) : null}
        {actionHref ? (
          <Button asChild size="sm" variant="outline" className="mt-2">
            <a href={actionHref}>{actionLabel}</a>
          </Button>
        ) : (
          <Button size="sm" variant="outline" className="mt-2" onClick={() => window.location.reload()}>
            {actionLabel}
          </Button>
        )}
      </div>
    </Card>
  );
}
