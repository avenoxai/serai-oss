"use client";

import { useEffect, useState } from "react";
import { AnimatePresence, m, useReducedMotion } from "framer-motion";
import { agentLogoLockups } from "@/lib/agent-logos";

/**
 * Inline rotator — "Use your [◇ Claude] subscription".
 * Uses size-normalized square icon marks + our own typography for the name, so every
 * agent renders at an identical visual weight (the lockups themselves are inconsistent).
 */
export function AgentRotator({ intervalMs = 2200 }: { intervalMs?: number }) {
  const reduce = useReducedMotion();
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (reduce) return;
    const id = setInterval(
      () => setIndex((prev) => (prev + 1) % agentLogoLockups.length),
      intervalMs
    );
    return () => clearInterval(id);
  }, [reduce, intervalMs]);

  const agent = agentLogoLockups[index] ?? agentLogoLockups[0];
  if (!agent) return null;

  return (
    <span className="inline-flex items-center align-middle">
      <AnimatePresence mode="wait" initial={false}>
        <m.span
          key={agent.slug}
          className="inline-flex items-center gap-1.5"
          initial={reduce ? false : { opacity: 0, y: 5 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduce ? { opacity: 0 } : { opacity: 0, y: -5 }}
          transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {/* First-frame stays eager (no loading attr) so it paints with the hero,
              but it now points at a ~4KB webp instead of the 96KB PNG that used to
              race the hero LCP image for a rel=preload slot. */}
          <img
            src={agent.squareIconSmall}
            alt=""
            aria-hidden
            width={128}
            height={128}
            className="h-[1.25em] w-[1.25em] shrink-0 object-contain"
          />
          <span className="font-medium text-parchment">{agent.name}</span>
        </m.span>
      </AnimatePresence>
    </span>
  );
}
