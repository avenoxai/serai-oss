"use client";

import { useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";

type SpotlightCardProps = {
  children: ReactNode;
  className?: string;
  /** Radius of the firelight pool in px. */
  radius?: number;
  /** Center color of the pool — ember by default. */
  color?: string;
  /** Also trace the border with the same light. */
  border?: boolean;
};

/**
 * Firelight pools under the cursor. Tracks the mouse via CSS custom properties (no React
 * re-render per move), so it's cheap. On-brand: the light follows where you look.
 */
export function SpotlightCard({
  children,
  className,
  radius = 380,
  color = "rgba(214, 133, 47, 0.13)",
  border = true
}: SpotlightCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const frame = useRef<number>(0);

  const onMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el) return;
    const { clientX, clientY } = e;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const rect = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${clientX - rect.left}px`);
      el.style.setProperty("--my", `${clientY - rect.top}px`);
    });
  };

  return (
    <div
      ref={ref}
      onMouseMove={onMove}
      className={cn("group relative isolate", className)}
      style={{ ["--mx" as string]: "50%", ["--my" as string]: "50%" }}
    >
      {/* Border light — a hairline that warms where the cursor passes. */}
      {border ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-20 rounded-[inherit] opacity-0 transition-opacity duration-300 group-hover:opacity-100"
          style={{
            background: `radial-gradient(${radius}px circle at var(--mx) var(--my), rgba(230,161,78,0.5), transparent 60%)`,
            WebkitMask:
              "linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0)",
            WebkitMaskComposite: "xor",
            maskComposite: "exclude",
            padding: "1px"
          }}
        />
      ) : null}
      {/* Fill pool. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 z-0 rounded-[inherit] opacity-0 transition-opacity duration-300 group-hover:opacity-100"
        style={{
          background: `radial-gradient(${radius}px circle at var(--mx) var(--my), ${color}, transparent 65%)`
        }}
      />
      <div className="relative z-10 h-full">{children}</div>
    </div>
  );
}
