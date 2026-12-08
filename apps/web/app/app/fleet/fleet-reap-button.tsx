"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { hubKeys, type HubScopeKey } from "@/lib/query/keys";

type Phase =
  | { step: "idle" }
  | { step: "previewing" }
  | { step: "confirm"; reapable: number }
  | { step: "applying" }
  | { step: "done"; reaped: number }
  | { step: "error"; message: string };

// Staleness window used when the "abandon stalled" escalation is toggled on. The plain reaper
// uses the dashboard's own staleHours; abandoning provably-dead lanes uses a wider 72h floor.
const ABANDON_STALE_HOURS = 72;

async function postReap(
  dryRun: boolean,
  olderThanHours: number,
  abandonStalled: boolean,
  scope?: { workspaceId?: string | null; projectId?: string | null }
): Promise<{ reapable: number; reaped: number }> {
  const body: {
    dryRun: boolean;
    olderThanHours: number;
    abandonStalled?: boolean;
    workspaceId?: string;
    projectId?: string;
  } = {
    dryRun,
    olderThanHours
  };
  if (abandonStalled) body.abandonStalled = true;
  if (scope?.workspaceId) body.workspaceId = scope.workspaceId;
  if (scope?.projectId) body.projectId = scope.projectId;
  const response = await fetch("/api/fleet/reap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    cache: "no-store",
    body: JSON.stringify(body)
  });
  const payload = (await response.json().catch(() => ({}))) as {
    error?: string;
    result?: { reapable?: number; reaped?: number };
  };
  if (!response.ok) throw new Error(payload.error ?? `Reap request failed (${response.status}).`);
  return { reapable: payload.result?.reapable ?? 0, reaped: payload.result?.reaped ?? 0 };
}

// Dry-run-first reaper trigger: the first click only previews (no write seat
// needed); applying is a second, explicit click and the API enforces editor+.
export function FleetReapButton({
  reapable,
  staleHours,
  scope
}: {
  reapable: number;
  staleHours: number;
  scope?: { workspaceId?: string | null; projectId?: string | null };
}) {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>({ step: "idle" });
  const [abandonStalled, setAbandonStalled] = useState(false);
  const queryScope: HubScopeKey | undefined = scope?.workspaceId
    ? { workspaceId: scope.workspaceId, projectId: scope.projectId ?? null }
    : undefined;
  // When escalating to the abandon lane, widen the staleness window to the 72h floor.
  const effectiveHours = abandonStalled ? ABANDON_STALE_HOURS : staleHours;

  const preview = async () => {
    setPhase({ step: "previewing" });
    try {
      const result = await postReap(true, effectiveHours, abandonStalled, scope);
      setPhase({ step: "confirm", reapable: result.reapable });
    } catch (error) {
      setPhase({ step: "error", message: (error as Error).message });
    }
  };

  const apply = async () => {
    setPhase({ step: "applying" });
    try {
      const result = await postReap(false, effectiveHours, abandonStalled, scope);
      setPhase({ step: "done", reaped: result.reaped });
      if (queryScope) {
        void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "fleet") });
      }
    } catch (error) {
      setPhase({ step: "error", message: (error as Error).message });
    }
  };

  if (phase.step === "confirm") {
    return (
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground">
          {phase.reapable === 0 ? "Nothing to reap." : `${phase.reapable} run${phase.reapable === 1 ? "" : "s"} would settle.`}
        </span>
        {phase.reapable > 0 ? (
          <Button size="sm" onClick={apply}>
            Reap {phase.reapable} run{phase.reapable === 1 ? "" : "s"}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => setPhase({ step: "idle" })}>
          Cancel
        </Button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      {phase.step === "done" ? (
        <span className="text-xs text-emerald-600 dark:text-emerald-400">
          Reaped {phase.reaped} run{phase.reaped === 1 ? "" : "s"}.
        </span>
      ) : null}
      {phase.step === "error" ? (
        <span className="max-w-[280px] truncate text-xs text-rose-600 dark:text-rose-400" title={phase.message}>
          {phase.message}
        </span>
      ) : null}
      <label
        className="flex items-center gap-1.5 text-xs text-muted-foreground"
        title={`Also abandon provably-dead lanes idle ${ABANDON_STALE_HOURS}h+ (requires an editor+ seat)`}
      >
        <input
          type="checkbox"
          className="h-3.5 w-3.5"
          checked={abandonStalled}
          disabled={phase.step === "previewing" || phase.step === "applying"}
          onChange={(event) => setAbandonStalled(event.target.checked)}
        />
        Abandon stalled ({ABANDON_STALE_HOURS}h+)
      </label>
      <Button
        size="sm"
        variant="outline"
        onClick={preview}
        disabled={phase.step === "previewing" || phase.step === "applying"}
        title={`Dry-run the reaper with a ${effectiveHours}h staleness threshold`}
      >
        {phase.step === "previewing"
          ? "Previewing…"
          : phase.step === "applying"
            ? "Reaping…"
            : reapable > 0
              ? `Preview reap (${reapable})`
              : "Preview reap"}
      </Button>
    </div>
  );
}
