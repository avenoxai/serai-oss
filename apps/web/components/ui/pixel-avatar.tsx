import { buildPixelAvatar } from "@/lib/pixel-avatar";
import { cn } from "@/lib/utils";

type PixelAvatarProps = {
  /** Stable per-user seed (user id, or a stored shuffle seed). */
  seed: string;
  /** Accessible label / tooltip. */
  title?: string;
  className?: string;
};

// Renders a deterministic pixel critter as inline SVG. Pure + side-effect free,
// so it works in server and client components alike. Sizing comes from the
// parent (the svg fills its box); wrap it in a rounded, clipped container to get
// the circular avatar chip.
export function PixelAvatar({ seed, title, className }: PixelAvatarProps) {
  const { cells, palette, size } = buildPixelAvatar(seed);
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={title ?? "Profile avatar"}
      className={cn("h-full w-full", className)}
    >
      <rect width={size} height={size} fill={palette.bg} />
      {cells.map((c) => (
        <rect key={`${c.x}-${c.y}`} x={c.x} y={c.y} width={1} height={1} fill={c.fill} />
      ))}
    </svg>
  );
}
