"use client";

import { useRef, type ElementType, type Ref } from "react";
import { m, useInView, useReducedMotion } from "framer-motion";
import { cn } from "@/lib/utils";

type MaskRevealProps = {
  /** Each entry is one display line, revealed in its own clip mask with a stagger. */
  lines: string[];
  className?: string;
  /** Wrapper element — keep heading semantics (h1/h2) where they belong. */
  as?: ElementType;
  /** Delay before the first line begins, in seconds. */
  delay?: number;
  /** Gap between successive lines, in seconds. */
  stagger?: number;
  duration?: number;
  /**
   * Above-the-fold (hero) mode: render the entrance as pure CSS instead of framer, so the
   * headline is legible at first paint before framer-motion hydrates. Plain elements (never
   * `m.*`) with the `hero-rise-line` keyframe — hydration cannot re-hide or restart them.
   * Keep it off for below-the-fold headlines so they retain the framer whileInView trigger.
   */
  immediate?: boolean;
};

/**
 * Headline lines rise from behind an invisible edge instead of fading in — the single
 * biggest "an agency made this" tell, for almost no cost. The clip mask hides each line
 * until it slides up into place.
 *
 * The in-view trigger observes the WRAPPER, not the travelling spans: a span sitting at
 * translateY(115%) is fully clipped by its overflow-hidden parent, and a fully-clipped
 * element never intersects, so `whileInView` on the span itself can never fire (the
 * headline stays hidden forever — bitten in the hero). The wrapper is in normal flow and
 * untransformed, so it intersects reliably; the spans just follow its signal.
 * Reduced-motion renders the lines statically.
 */
export function MaskReveal({
  lines,
  className,
  as,
  delay = 0,
  stagger = 0.09,
  duration = 0.85,
  immediate = false
}: MaskRevealProps) {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement>(null);
  const inView = useInView(ref, { once: true, margin: "-12% 0px -12% 0px" });
  const Tag = (as ?? "div") as ElementType;
  const ease = [0.22, 1, 0.36, 1] as const;

  // Above-the-fold CSS mode: no framer, no in-view observer — the lines animate at first paint
  // via the `hero-rise-line` keyframe (translateY 115% -> 0, matching the framer config below),
  // staggered per line. `animation-fill-mode: both` (set in the class) holds each line in the
  // pre-delay hidden pose so there is no flash-then-restart when React hydrates these plain
  // elements. Reduced motion is honored by the globals.css kill-switch (animation: none), which
  // leaves each line in its natural visible position — exactly like the framer reduced path.
  if (immediate) {
    return (
      <Tag className={cn(className)} aria-label={lines.join(" ")}>
        {lines.map((line, i) => (
          <span key={`${line}-${i}`} aria-hidden className="block overflow-hidden pb-[0.08em]">
            <span
              className="block hero-rise-line"
              style={{ animationDelay: `${delay + i * stagger}s`, animationDuration: `${duration}s` }}
            >
              {line}
            </span>
          </span>
        ))}
      </Tag>
    );
  }

  return (
    <Tag ref={ref as Ref<HTMLElement>} className={cn(className)} aria-label={lines.join(" ")}>
      {lines.map((line, i) => (
        // overflow-hidden clips the line; the inner span is what travels.
        <span key={`${line}-${i}`} aria-hidden className="block overflow-hidden pb-[0.08em]">
          {reduce ? (
            <span className="block">{line}</span>
          ) : (
            <m.span
              className="block"
              initial={{ y: "115%" }}
              animate={inView ? { y: 0 } : undefined}
              transition={{ duration, delay: delay + i * stagger, ease }}
            >
              {line}
            </m.span>
          )}
        </span>
      ))}
    </Tag>
  );
}
