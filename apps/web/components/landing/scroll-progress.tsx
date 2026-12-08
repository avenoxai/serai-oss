"use client";

import { m, useReducedMotion, useScroll, useSpring } from "framer-motion";

/**
 * A hairline ember progress bar pinned to the top edge — tracks how far you've travelled
 * down the page. Sits above the nav (z-[60]).
 */
export function ScrollProgress() {
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll();
  const scaleX = useSpring(scrollYProgress, { stiffness: 120, damping: 30, mass: 0.3 });

  if (reduce) return null;

  return (
    <m.div
      aria-hidden
      style={{ scaleX }}
      className="fixed inset-x-0 top-0 z-[60] h-[2px] origin-left bg-gradient-to-r from-ember-deep via-ember to-ember-soft shadow-[0_0_12px_rgba(214,133,47,0.6)]"
    />
  );
}
