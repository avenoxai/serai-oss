import { ChevronRight, RefreshCw } from "lucide-react";
import { IntegrationLogo } from "@/components/ui-bits/integration-logo";
import { StatusPill } from "@/components/ui-bits/status-pill";
import type { IntegrationRow } from "@/lib/dao/control-plane-overview";
import { relativeMinAgo } from "@/lib/format";
import { cn } from "@/lib/utils";
import { APP_BASE } from "@/lib/nav";
import { PanelFrame } from "./panel-frame";

export function PanelIntegrationRouter({
  rows,
  allHealthy,
  lastCheckedMinAgo
}: {
  rows: IntegrationRow[];
  allHealthy: boolean;
  lastCheckedMinAgo: number;
}) {
  return (
    <PanelFrame
      index={7}
      title="Integration Router"
      viewAllHref={`${APP_BASE}/tools`}
      footer={
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                allHealthy ? "bg-emerald-500" : "bg-amber-500"
              )}
            />
            {rows.length === 0
              ? "No integrations connected"
              : allHealthy
                ? "All integrations healthy"
                : "Some integrations need attention"}
          </span>
          {rows.length > 0 ? (
            <span className="inline-flex items-center gap-1">
              Last checked {relativeMinAgo(lastCheckedMinAgo)}
              <RefreshCw className="h-3 w-3" />
            </span>
          ) : null}
        </div>
      }
    >
      {rows.length === 0 ? (
        <p className="px-1 py-3 text-xs text-muted-foreground">
          No integrations yet. Connect one from <code className="font-mono">{`${APP_BASE}/tools`}</code>.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((integration) => (
            <li key={integration.id} className="flex items-center gap-3 py-3">
              <IntegrationLogo appSlug={integration.appSlug} />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium text-foreground">
                  {integration.name}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {integration.caption}
                </span>
              </div>
              <StatusPill
                tone={integration.status === "connected" || integration.status === "healthy" ? "healthy" : "pending"}
                withDot
              >
                {integration.status === "connected" ? "Healthy" : integration.status}
              </StatusPill>
              <span className="hidden text-xs text-muted-foreground md:inline">
                {integration.importedToolCount} tools
              </span>
              <ChevronRight className="h-4 w-4 text-muted-foreground" />
            </li>
          ))}
        </ul>
      )}
    </PanelFrame>
  );
}
