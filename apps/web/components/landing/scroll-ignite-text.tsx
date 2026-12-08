"use client";

import { useRef, type ElementType, type Ref } from "react";
import {
  m,
  useMotionTemplate,
  useReducedMotion,
  useScroll,
  useTransform
} from "framer-motion";
import { cn } from "@/lib/utils";

type ScrollIgniteTextProps = {
  /** Plain string — painted by one sweeping gradient front as it crosses the viewport. */
  children: string;
  className?: string;
  /** Rendered wrapper element. Headings keep their semantics; defaults to a paragraph. */
  as?: ElementType;
  /** Dim "unlit" color the text starts at, before the ember reaches it. */
  from?: string;
  /** The peak ember color the front flares through as it ignites. */
  via?: string;
  /** Final settled color once the text is fully lit. */
  to?: string;
  /** Let the ember dwell longer as it passes — a hotter flare for the punchy lines. */
  glow?: boolean;
};

/**
 * Scroll-driven type that *catches fire*. A single gradient front (settled → ember → unlit)
 * sweeps diagonally across the block as it crosses the viewport, painted through
 * `background-clip: text` — one animated element and one motion value, instead of a motion
 * span per character. The diagonal angle means wrapped lines ignite in reading order, and
 * the continuous gradient reads as firelight travelling through the text rather than a
 * letter-by-letter flip. Honors reduced-motion.
 */
export function ScrollIgniteText({
  children,
  className,
  as,
  from = "#5C5F63",
  via = "#E6A14E",
  to = "#EDE6D6",
  glow = false
}: ScrollIgniteTextProps) {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement>(null);
  const Tag = (as ?? "p") as ElementType;

  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start 0.85", "end 0.45"]
  });

  // The front travels past both edges so the first character starts unlit and the
  // last settles fully — the band half-width below is absorbed by the overshoot.
  const band = glow ? 18 : 12;
  const pos = useTransform(scrollYProgress, [0, 1], [-band, 100 + band]);
  // Glow lines hold the ember across a plateau before settling; plain lines flick
  // through it once at the front's center (zero-width plateau).
  const dwell = glow ? 4 : 0;
  const image = useMotionTemplate`linear-gradient(105deg, ${to} calc(${pos}% - ${band}%), ${via} calc(${pos}% - ${dwell}%), ${via} calc(${pos}% + ${dwell}%), ${from} calc(${pos}% + ${band}%))`;

  if (reduce) {
    return (
      <Tag ref={ref as Ref<HTMLElement>} className={cn(className)} style={{ color: to }}>
        {children}
      </Tag>
    );
  }

  return (
    <Tag ref={ref as Ref<HTMLElement>} className={cn(className)}>
      <m.span
        className="inline"
        style={{
          backgroundImage: image,
          WebkitBackgroundClip: "text",
          backgroundClip: "text",
          color: "transparent"
        }}
      >
        {children}
      </m.span>
    </Tag>
  );
}
