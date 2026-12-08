"use client";

import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Radio, Search, Wifi, WifiOff } from "lucide-react";
import type {
  RedactedWarRoomSnapshot,
  WarRoomConnectionState,
  WarRoomExecutionLog,
  WorkflowLiveItem
} from "@serai/core";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { EmptyState } from "@/components/ui-bits/empty-state";
import {
  countWarRoomExecutionLogs,
  filterWarRoomExecutionLogs,
  warRoomLogTabs,
  type WarRoomLogTab
} from "@/lib/war-room/log-filter";
import { useWarRoomRealtime } from "./use-war-room-realtime";

// Inlined from @serai/core (war-room.ts) so this client component never imports the
// core barrel at runtime — that would drag node:fs/node:path (the hub store) into the
// browser bundle. The values are the locked graceful-degradation polling cadence.
const warRoomPollingConfig = {
  fastIntervalMs: 5 * 1000,
  slowIntervalMs: 15 * 1000,
  fastWindowMs: 60 * 1000,
  jitterMs: 1000
} as const;

function nextWarRoomConnectionState(input: { realtimeHealthy: boolean; caughtUp: boolean }): WarRoomConnectionState {
  if (!input.realtimeHealthy) return "delayed";
  return input.caughtUp ? "live" : "catching-up";
}

const statusTone: Record<string, "healthy" | "neutral"> = {
  running: "healthy",
  open: "healthy",
  waiting_approval: "neutral",
  blocked: "neutral",
  succeeded: "healthy",
  failed: "neutral",
  cancelled: "neutral",
  stale: "neutral",
  archived: "neutral"
};

const connectionLabel: Record<WarRoomConnectionState, string> = {
  live: "Live",
  "catching-up": "Catching up",
  delayed: "Delayed — polling"
};

const logLevelTone: Record<string, "healthy" | "pending" | "external" | "neutral"> = {
  debug: "neutral",
  info: "healthy",
  warn: "pending",
  error: "external"
};

// Module-level memoized row: logs are immutable by id, so streamed events / search keystrokes
// only re-render the rows whose log object actually changed, not the whole growing list.
export const LogRow = memo(function LogRow({ log }: { log: WarRoomExecutionLog }) {
  return (
    <div className="rounded-md border border-border bg-background px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] text-muted-foreground">#{log.sequence}</span>
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <AgentIcon surface={log.surface} size="sm" className="h-5 w-5" />
          {log.surface}
        </span>
      </div>
      <p className="mt-1 text-sm font-medium text-foreground">{log.message}</p>
      <div className="mt-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <StatusPill tone="neutral">{log.lane}</StatusPill>
          <StatusPill tone={logLevelTone[log.level] ?? "neutral"}>{log.level}</StatusPill>
        </div>
        <span className="text-[11px] text-muted-foreground">{log.eventType}</span>
      </div>
    </div>
  );
});

function minutesAgo(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return `${mins}m ago`;
}

export function WarRoomLive({
  initialSnapshot,
  projectId,
  actorId
}: {
  initialSnapshot: RedactedWarRoomSnapshot;
  projectId: string;
  actorId?: string;
}) {
  // Realtime is the primary transport (LG5): subscribe to the private project channel and
  // apply the sequence-based patch protocol. HTTP polling below is the degraded fallback,
  // active only while the channel is unhealthy.
  const { snapshot, realtimeHealthy, caughtUp, refresh } = useWarRoomRealtime({
    projectId,
    actorId,
    initialSnapshot
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [activeLogTab, setActiveLogTab] = useState<WarRoomLogTab>("all");
  const [logQuery, setLogQuery] = useState("");
  // Filter off the keystroke stream: the input stays at the live value while the (now cheap,
  // cached) filter runs at lower priority, so typing doesn't re-filter the whole log on each char.
  const deferredLogQuery = useDeferredValue(logQuery);

  const connectionState = nextWarRoomConnectionState({ realtimeHealthy, caughtUp });

  // Fallback polling: only runs while realtime is unhealthy. Once the channel subscribes,
  // this effect tears the timer down and the live patch protocol drives updates instead.
  useEffect(() => {
    if (realtimeHealthy) {
      if (timer.current) clearTimeout(timer.current);
      return;
    }
    // Anchor the fast→slow ramp to THIS disconnect (the effect re-runs when realtimeHealthy flips
    // false), not to mount, so a drop after the initial window still gets the fast catch-up burst.
    const disconnectedAt = Date.now();
    const tick = () => {
      // Skip the network fetch while the tab is hidden — the loop keeps rescheduling cheaply, and
      // the visibilitychange handler below fires an immediate catch-up the moment the tab returns.
      if (typeof document === "undefined" || !document.hidden) {
        void refresh();
      }
      const elapsed = Date.now() - disconnectedAt;
      const base = elapsed < warRoomPollingConfig.fastWindowMs ? warRoomPollingConfig.fastIntervalMs : warRoomPollingConfig.slowIntervalMs;
      const jitter = Math.random() * warRoomPollingConfig.jitterMs;
      timer.current = setTimeout(tick, base + jitter);
    };
    timer.current = setTimeout(tick, warRoomPollingConfig.fastIntervalMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [realtimeHealthy, refresh]);

  const liveItems = snapshot.liveItems;
  const executionLogs = snapshot.executionLogs;
  const filteredLogs = useMemo(
    // Newest-first for display; the reversal runs once per data change instead of in JSX on
    // every render. filterWarRoomExecutionLogs returns a fresh array; slice keeps it defensive.
    () => filterWarRoomExecutionLogs(executionLogs, { tab: activeLogTab, query: deferredLogQuery }).slice().reverse(),
    [activeLogTab, executionLogs, deferredLogQuery]
  );
  const logCounts = useMemo(() => countWarRoomExecutionLogs(executionLogs), [executionLogs]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between rounded-xl border border-border bg-card shadow px-4 py-3">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {connectionState === "live" ? (
            <Wifi className="h-4 w-4 text-emerald-600" />
          ) : connectionState === "catching-up" ? (
            <Radio className="h-4 w-4 text-amber-500" />
          ) : (
            <WifiOff className="h-4 w-4 text-amber-500" />
          )}
          <span className="font-medium text-foreground">{connectionLabel[connectionState]}</span>
          <span className="text-xs">
            head #{snapshot.latestSequence} · {executionLogs.length} logs · {liveItems.length} active
          </span>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
        >
          Refresh
        </button>
      </div>

      <section className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Activity className="h-4 w-4 text-muted-foreground" />
            Live Workflow
          </h2>
          {liveItems.length === 0 && (
            <EmptyState
              title="No active work in the last 60 minutes"
              description="Run a governed tool from Codex, Claude Code, or the CLI to see it appear here."
            />
          )}
          {liveItems.map((item: WorkflowLiveItem) => (
            <article key={item.id} className="rounded-xl border border-border bg-card shadow p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AgentIcon surface={item.surface} size="sm" />
                  <StatusPill tone={statusTone[item.status] ?? "neutral"} withDot>
                    {item.status}
                  </StatusPill>
                  <StatusPill tone="neutral">{item.kind}</StatusPill>
                  <StatusPill tone="neutral">{item.surface}</StatusPill>
                </div>
                <span className="text-[11px] text-muted-foreground">{minutesAgo(item.updatedAt)}</span>
              </div>
              <p className="mt-2 text-sm font-medium text-foreground">{item.title}</p>
              {item.risk && <p className="mt-1 text-xs text-muted-foreground">risk: {item.risk}</p>}
            </article>
          ))}
        </div>

        <aside className="space-y-3">
          <div className="space-y-3">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Radio className="h-4 w-4 text-muted-foreground" />
              Execution Logs
            </h2>
            <div className="grid gap-2">
              <div className="grid grid-cols-4 gap-1 rounded-xl border border-border bg-card shadow p-1">
                {warRoomLogTabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveLogTab(tab.id)}
                    className={`min-h-9 rounded px-2 text-xs font-medium transition ${
                      activeLogTab === tab.id
                        ? "bg-foreground text-background"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    <span className="block truncate">{tab.label}</span>
                    <span className="block text-[10px] opacity-70">{logCounts[tab.id]}</span>
                  </button>
                ))}
              </div>
              <label className="flex min-h-10 items-center gap-2 rounded-md border border-border bg-background px-3 text-xs text-muted-foreground">
                <Search className="h-4 w-4 shrink-0" />
                <input
                  value={logQuery}
                  onChange={(event) => setLogQuery(event.target.value)}
                  placeholder="Search logs"
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
                />
              </label>
            </div>
          </div>
          <div className="space-y-2">
            {filteredLogs.length === 0 && (
              <EmptyState title="Waiting for logs…" />
            )}
            {filteredLogs.map((log) => (
              <LogRow key={log.id} log={log} />
            ))}
          </div>
        </aside>
      </section>
    </div>
  );
}
