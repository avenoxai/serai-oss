import { cn } from "@/lib/utils";

/**
 * Architectural guide rails — faint vertical hairlines pinned at the content column's edges,
 * fading top and bottom. The "engineered blueprint" frame that makes a layout read as
 * agency-designed. Absolute + full document height so the rails track the same centered
 * column as the in-flow content (no scrollbar drift).
 * Inspiration: Fastino / GLiNER's gutter rules.
 */
export function FrameLines({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 z-40 hidden justify-center md:flex",
        className
      )}
    >
      <div className="relative h-full w-full max-w-7xl px-6 lg:px-10">
        <span className="absolute inset-y-0 left-6 w-px bg-gradient-to-b from-transparent via-parchment/[0.09] to-transparent lg:left-10" />
        <span className="absolute inset-y-0 right-6 w-px bg-gradient-to-b from-transparent via-parchment/[0.09] to-transparent lg:right-10" />
      </div>
    </div>
  );
}
