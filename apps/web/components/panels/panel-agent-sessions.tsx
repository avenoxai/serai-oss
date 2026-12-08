import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { StatusPill } from "@/components/ui-bits/status-pill";
import type { AgentSessionRow } from "@/lib/dao/control-plane-overview";
import { relativeMinAgo } from "@/lib/format";
import { cn } from "@/lib/utils";
import { APP_BASE } from "@/lib/nav";
import { PanelFrame } from "./panel-frame";

export function PanelAgentSessions({
  rows,
  liveCount,
  total
}: {
  rows: AgentSessionRow[];
  liveCount: number;
  total: number;
}) {
  return (
    <PanelFrame
      index={1}
      title="Agent Sessions"
      viewAllHref={`${APP_BASE}/agents`}
      footer={
        <span className="flex items-center gap-1.5">
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              liveCount > 0 ? "bg-emerald-500" : "bg-muted-foreground/40"
            )}
          />
          {liveCount} of {total} agents active
        </span>
      }
    >
      {rows.length === 0 ? (
        <p className="px-1 py-3 text-xs text-muted-foreground">
          No agents enrolled yet. Run <code className="font-mono">hub connect</code> to claim one.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((session) => (
            <li key={session.id} className="flex items-center gap-3 py-3">
              <AgentIcon surface={session.surface} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm font-medium text-foreground">
                    {session.displayName}
                  </span>
                  <StatusPill tone={session.isLive ? "live" : "idle"}>
                    {session.isLive ? "LIVE" : "IDLE"}
                  </StatusPill>
                </div>
                <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="truncate">{session.runtimeFamily}</span>
                  <span aria-hidden>/</span>
                  <span className="uppercase">{session.connectionMode}</span>
                </div>
              </div>
              <span className="hidden truncate text-xs text-muted-foreground md:inline">
                {session.activity}
              </span>
              <span className="text-xs text-muted-foreground">
                {relativeMinAgo(session.lastSeenMinAgo)}
              </span>
              <span
                className={cn(
                  "h-2 w-2 rounded-full",
                  session.isLive ? "bg-emerald-500" : "bg-muted-foreground/40"
                )}
                aria-hidden
              />
            </li>
          ))}
        </ul>
      )}
    </PanelFrame>
  );
}
