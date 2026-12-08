"use client";

import { useRef, type ReactNode } from "react";
import { m, useReducedMotion, useScroll, useTransform } from "framer-motion";
import { SpotlightCard } from "./spotlight-card";
import { VideoFrame } from "./video-frame";

type BeatMediaProps = {
  still: string;
  label: string;
  caption: string;
  /** Floating glass chip(s) layered over the media — the live product surface. */
  callout?: ReactNode;
};

/**
 * The product-beat media slot: a still/video frame that drifts on scroll (parallax depth),
 * warms under the cursor, and carries a floating callout chip showing the real hub surface.
 */
export function BeatMedia({ still, label, caption, callout }: BeatMediaProps) {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start end", "end start"]
  });
  // Gentle counter-drift for depth — the frame floats against the page scroll.
  const y = useTransform(scrollYProgress, [0, 1], [36, -36]);
  // Slow Ken Burns inside the clip: the still settles from a slight zoom as it travels
  // through the viewport, so every frame reads as live footage rather than a pasted image.
  const innerScale = useTransform(scrollYProgress, [0, 1], [1.08, 1]);

  return (
    <div ref={ref}>
      <m.div style={reduce ? undefined : { y }}>
        <SpotlightCard className="rounded-[20px] border border-parchment/10 p-1.5">
          <div className="relative overflow-hidden rounded-[14px]">
            <m.div style={reduce ? undefined : { scale: innerScale }}>
              <VideoFrame
                className="rounded-[14px]"
                aspect="aspect-[4/3]"
                still={still}
                label={label}
                caption={caption}
              />
            </m.div>
            {callout ? (
              <div className="pointer-events-none absolute inset-0 flex items-end p-4 sm:p-5">
                {callout}
              </div>
            ) : null}
          </div>
        </SpotlightCard>
      </m.div>
    </div>
  );
}
