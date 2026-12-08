import type { ArchEdgeKind } from "@/lib/architecture/types";
import { EDGE_KIND_STYLE } from "@/lib/architecture/wires";
import { cn } from "@/lib/utils";

/**
 * A short sample of a wire in its kind's color AND dash pattern — the legend never relies on
 * color alone, so the swatch always shows the stroke shape too.
 */
export function KindSwatch({ kind, className, width = 26 }: { kind: ArchEdgeKind; className?: string; width?: number }) {
  const style = EDGE_KIND_STYLE[kind];
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={width}
      height={8}
      viewBox={`0 0 ${width} 8`}
      className={cn("shrink-0", className)}
    >
      <line
        x1={2}
        y1={4}
        x2={width - 2}
        y2={4}
        stroke={style.color}
        strokeWidth={2}
        strokeDasharray={style.dasharray}
        strokeLinecap={style.linecap}
      />
    </svg>
  );
}
