"use client";

import { m, useReducedMotion } from "framer-motion";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

type RevealProps = {
  children: ReactNode;
  className?: string;
  delay?: number;
  /** Vertical travel distance in px. */
  y?: number;
  /**
   * Above-the-fold (hero) mode: render as a pure-CSS entrance (the `hero-rise-fade` keyframe)
   * instead of a framer `m.div`, so the subline/CTAs are visible at first paint before
   * framer-motion hydrates. A plain element — hydration cannot re-hide or restart it. Leave
   * off for below-the-fold reveals so they keep the framer whileInView scroll trigger.
   */
  immediate?: boolean;
};

/** Single-beat in-view entrance — restrained, the Palantir way. One motion per element, then it rests. */
export function Reveal({ children, className, delay = 0, y = 18, immediate = false }: RevealProps) {
  const reduce = useReducedMotion();

  // Above-the-fold CSS mode: the `hero-rise-fade` keyframe reproduces the framer path exactly
  // (opacity 0 + translateY(y) -> visible, 0.7s, cubic-bezier(0.22,1,0.36,1)). The travel is
  // passed via the --hero-rise-y custom property and the delay inline, so this one keyframe
  // mirrors every hero Reveal call. `animation-fill-mode: both` holds the hidden pose through
  // the delay (matching the old framer initial), so hydrating this plain element causes no
  // flash or jump. Reduced motion is frozen by the globals.css kill-switch, leaving the
  // element in its natural visible state — identical to the framer `initial={false}` path.
  if (immediate) {
    return (
      <div
        className={cn("hero-rise-fade", className)}
        style={{ animationDelay: `${delay}s`, ["--hero-rise-y" as string]: `${y}px` }}
      >
        {children}
      </div>
    );
  }

  return (
    <m.div
      className={cn(className)}
      initial={reduce ? false : { opacity: 0, y }}
      whileInView={reduce ? undefined : { opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "-12% 0px -12% 0px" }}
      transition={{ duration: 0.7, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </m.div>
  );
}
