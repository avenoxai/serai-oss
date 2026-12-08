"use client";

import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import type { HubSyncStatus } from "@/lib/sync/use-hub-sync";
import { LazyTooltip } from "./lazy-tooltip";

const HEALTH_POLL_MS = 120_000;
const HEALTH_CACHE_TTL_MS = 60_000;

type ComponentStatus = "ok" | "down" | "unknown";
type HealthState = "checking" | "ok" | "down";

type HealthBody = {
  status: "ok" | "degraded" | "down";
  components: Record<string, ComponentStatus>;
};

let cachedHealth: { state: HealthState; checkedAt: number } | null = null;
let inflightHealth: Promise<HealthState> | null = null;

function formatUtcTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const month = date.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  const day = pad(date.getUTCDate());
  return `${month} ${day} · ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

async function fetchHealth(): Promise<HealthState> {
  const now = Date.now();
  if (cachedHealth && now - cachedHealth.checkedAt < HEALTH_CACHE_TTL_MS) return cachedHealth.state;
  if (inflightHealth) return inflightHealth;

  inflightHealth = fetch("/api/health", { cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) return "down" as const;
      const body = (await res.json()) as Partial<HealthBody>;
      return body.status === "ok" || body.status === "degraded" ? "ok" as const : "down" as const;
    })
    .catch(() => "down" as const)
    .then((state) => {
      cachedHealth = { state, checkedAt: Date.now() };
      return state;
    })
    .finally(() => {
      inflightHealth = null;
    });

  return inflightHealth;
}

function useHealth(enabled: boolean): HealthState {
  const [state, setState] = useState<HealthState>("checking");

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const check = async () => {
      const next = await fetchHealth();
      if (!cancelled) setState(next);
    };
    check();
    const id = setInterval(check, HEALTH_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [enabled]);

  return state;
}

export function syncStatusView(status: HubSyncStatus): { label: string; dotClass: string; pulse: boolean } {
  if (status === "live") return { label: "Live", dotClass: "bg-status-live", pulse: true };
  if (status === "degraded") return { label: "Reconnecting", dotClass: "bg-amber-500", pulse: false };
  return { label: "Offline", dotClass: "bg-muted-foreground", pulse: false };
}

export function HubSyncStatusIndicator({ status }: { status: HubSyncStatus }) {
  const view = syncStatusView(status);
  return (
    <span className="flex items-center gap-1.5 text-muted-foreground" title={`Hub sync: ${view.label}`}>
      <span className="relative inline-flex h-1.5 w-1.5">
        {view.pulse && (
          <span className={cn("absolute inline-flex h-1.5 w-1.5 animate-pulse-dot rounded-full opacity-70", view.dotClass)} />
        )}
        <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", view.dotClass)} />
      </span>
      <span>{view.label}</span>
    </span>
  );
}

export function SidebarStatusCard({
  collapsed,
  onToggleCollapsed,
  syncStatus
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  syncStatus: HubSyncStatus;
}) {
  const [now, setNow] = useState<Date | null>(null);
  const health = useHealth(!collapsed);

  useEffect(() => {
    setNow(new Date());
    const id = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(id);
  }, []);

  if (collapsed) {
    return (
      <LazyTooltip content="Expand sidebar" side="right">
        <button
          type="button"
          className="mx-auto inline-flex h-8 w-8 items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0"
          onClick={onToggleCollapsed}
          aria-label="Expand sidebar"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </LazyTooltip>
    );
  }

  const dotClass =
    health === "ok"
      ? "bg-status-live"
      : health === "down"
        ? "bg-destructive"
        : "bg-muted-foreground";
  const healthLabel =
    health === "ok" ? "Hub API reachable" : health === "down" ? "API unreachable" : "Checking…";

  return (
    <div className="rounded-md border border-border/70 bg-background/60 p-3 text-xs">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-foreground">
          <span className="relative inline-flex h-1.5 w-1.5">
            {health === "ok" && (
              <span className={cn("absolute inline-flex h-1.5 w-1.5 animate-pulse-dot rounded-full opacity-70", dotClass)} />
            )}
            <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", dotClass)} />
          </span>
          <span className="font-medium">{healthLabel}</span>
        </span>
        <HubSyncStatusIndicator status={syncStatus} />
        <span className="font-mono text-[10px] text-muted-foreground" suppressHydrationWarning>
          {now ? formatUtcTime(now) : "—"}
        </span>
      </div>

      <p className="mt-3 text-[10px] text-muted-foreground">Only live health and sync status are shown here.</p>

      <button
        type="button"
        onClick={onToggleCollapsed}
        className="mt-3 flex items-center gap-1 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronLeft className="h-3 w-3" />
        Collapse
      </button>
    </div>
  );
}
