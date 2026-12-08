"use client";

import { LazyMotion } from "framer-motion";
import type { ReactNode } from "react";

const loadMotionFeatures = () => import("./motion-features").then((module) => module.default);

/**
 * Landing-surface motion boundary. Loads only the `domAnimation` feature bundle (~15KB) — fetched
 * asynchronously from ./motion-features after hydration, so it stays out of the landing first-load
 * JS (`m.*` elements render their initial state until it arrives) — and lets
 * every landing component render lightweight `m.*` elements instead of the full `motion.*` engine,
 * which drags the entire framer-motion chunk into the marketing First Load JS.
 *
 * `strict` makes the trade explicit: a stray full `motion.*` component under this provider throws
 * at runtime, so nothing can silently re-import the heavy engine. The landing surface uses no
 * layout/layoutId/drag props, so `domAnimation` (not `domMax`) is sufficient — scroll, spring,
 * whileInView, useInView, AnimatePresence, and motion values all live in the base feature set.
 */
export function MotionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={loadMotionFeatures} strict>
      {children}
    </LazyMotion>
  );
}
