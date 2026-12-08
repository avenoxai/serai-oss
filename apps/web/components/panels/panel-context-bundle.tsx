import { Brain, FileText, Fingerprint, Globe, Hammer, Wrench, type LucideIcon } from "lucide-react";
import { StatTile } from "@/components/ui-bits/stat-tile";
import type { ContextBundleTile } from "@/lib/dao/control-plane-overview";
import { APP_BASE } from "@/lib/nav";
import { PanelFrame } from "./panel-frame";

const ICON_MAP: Record<string, LucideIcon> = {
  memory: Brain,
  docs: FileText,
  skills: Hammer,
  soul: Fingerprint,
  tools: Wrench
};

export function PanelContextBundle({
  tiles,
  scope
}: {
  tiles: ContextBundleTile[];
  scope: string;
}) {
  return (
    <PanelFrame
      index={2}
      title="Context Bundle"
      subtitle="Global + Project scoped context"
      viewAllHref={`${APP_BASE}/context`}
      footer={
        <span className="flex items-center gap-1.5">
          <Globe className="h-3 w-3" />
          Scope: {scope}
        </span>
      }
    >
      <div className="grid grid-cols-2 gap-2.5">
        {tiles.map((tile) => {
          const Icon = ICON_MAP[tile.id] ?? Brain;
          return (
            <StatTile
              key={tile.id}
              icon={Icon}
              label={tile.label}
              value={tile.value}
              caption={tile.updatedMinAgo > 0 ? `Updated ${tile.updatedMinAgo}m ago` : "No updates yet"}
            />
          );
        })}
      </div>
    </PanelFrame>
  );
}
