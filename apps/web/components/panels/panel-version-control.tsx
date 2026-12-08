import { GitBranch, RotateCcw } from "lucide-react";
import { StatusPill } from "@/components/ui-bits/status-pill";
import type {
  CheckpointSummaryRow,
  VersionActivityRow,
  VersionStat
} from "@/lib/dao/control-plane-overview";
import { APP_BASE } from "@/lib/nav";
import { PanelFrame } from "./panel-frame";

export function PanelVersionControl({
  stats,
  checkpoints,
  activity,
  latestHash
}: {
  stats: VersionStat[];
  checkpoints: CheckpointSummaryRow[];
  activity: VersionActivityRow[];
  latestHash: string;
}) {
  return (
    <PanelFrame
      index={6}
      title="Version Control"
      subtitle="Skills, memories, docs, tools"
      viewAllHref={`${APP_BASE}/context`}
      footer={
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <RotateCcw className="h-3 w-3" />
            Rollbacks create restore versions
          </span>
          {latestHash ? <span className="font-mono text-[11px]">{latestHash}</span> : null}
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-3 gap-2">
          {stats.map((stat) => (
            <div key={stat.label} className="min-w-0 rounded-md border border-border bg-background p-3">
              <p className="truncate text-[10px] font-medium uppercase text-muted-foreground">
                {stat.label}
              </p>
              <p className="mt-1 text-lg font-semibold text-foreground">{stat.value}</p>
              <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{stat.detail}</p>
            </div>
          ))}
        </div>

        {checkpoints.length > 0 ? (
          <ul className="divide-y divide-border">
            {checkpoints.map((checkpoint) => (
              <li key={checkpoint.id} className="flex items-center gap-3 py-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                  <GitBranch className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">{checkpoint.name}</span>
                    <StatusPill tone="committed">{checkpoint.status.toUpperCase()}</StatusPill>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {checkpoint.ageMinAgo}m ago
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ) : null}

        {activity.length > 0 ? (
          <div className="space-y-2">
            {activity.map((item, index) => (
              <div key={`${item.kind}-${item.name}-${index}`} className="flex min-w-0 items-center gap-2 text-xs">
                <span className="w-14 shrink-0 font-mono uppercase text-muted-foreground">{item.kind}</span>
                <span className="min-w-0 flex-1 truncate text-foreground">{item.name}</span>
                <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {item.version}
                </span>
              </div>
            ))}
          </div>
        ) : checkpoints.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No version history yet. Receipts and checkpoints land here.
          </p>
        ) : null}
      </div>
    </PanelFrame>
  );
}
