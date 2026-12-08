import { cn } from "@/lib/utils";

// A loose flame/heart-shaped cluster on a 7-wide grid. `true` = a lit ember dot, the rest
// stay as faint field dots showing through. Drawn deterministically (no random) so SSR is stable.
const CLUSTER: boolean[] = [
  false, false, true,  true,  false, false, false,
  false, true,  true,  true,  true,  false, false,
  true,  true,  true,  true,  true,  true,  false,
  false, true,  true,  true,  true,  true,  false,
  false, false, true,  true,  true,  false, false,
  false, false, false, true,  false, false, false
];

/**
 * Dot-matrix field with a cluster of lit, flickering ember dots at its heart — the embers
 * settling in the grid. On-brand and cheap (CSS dot field + a fixed cluster). Drop it behind
 * a section with `className="absolute inset-0"`.
 * Inspiration: Fastino / GLiNER's footer dot grid.
 */
export function EmberField({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("overflow-hidden", className)}>
      {/* Faint field — masked so it dissolves toward the edges. */}
      <div
        className="absolute inset-0 [mask-image:radial-gradient(75%_75%_at_50%_50%,#000_25%,transparent_78%)]"
        style={{
          backgroundImage:
            "radial-gradient(circle, rgba(237,230,214,0.10) 1px, transparent 1.5px)",
          backgroundSize: "24px 24px"
        }}
      />
      {/* Lit cluster, aligned to a 24px pitch (4px cell + 20px gap). */}
      <div
        className="absolute left-1/2 top-1/2 grid -translate-x-1/2 -translate-y-1/2 gap-[20px]"
        style={{ gridTemplateColumns: "repeat(7, 4px)" }}
      >
        {CLUSTER.map((lit, i) =>
          lit ? (
            <span
              key={i}
              className="h-1 w-1 animate-ember-flicker rounded-full bg-ember"
              style={{
                animationDelay: `${(i % 6) * 0.45}s`,
                boxShadow: "0 0 9px rgba(214,133,47,0.75)"
              }}
            />
          ) : (
            <span key={i} className="h-1 w-1" />
          )
        )}
      </div>
    </div>
  );
}
