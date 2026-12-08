"use client";

import Link from "next/link";
import { useRef } from "react";
import { m, useScroll, useTransform, useReducedMotion } from "framer-motion";
import { HUB_HOME_URL } from "@/lib/nav";
import { BrandLogo } from "@/components/app-shell/brand-logo";
import { InstallCta } from "./install-cta";
import { VideoFrame } from "./video-frame";
import { AgentRotator } from "./agent-rotator";
import { Magnetic } from "./magnetic";
import { MaskReveal } from "./mask-reveal";
import { Reveal } from "./reveal";

export function Hero() {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();

  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start start", "end end"]
  });

  // The gate opening: the frame already fills most of the hero — only the final 10% expands
  // edge-to-edge, so the motion reads as a settle, not a reveal.
  const scale = useTransform(scrollYProgress, [0, 0.72], [0.85, 1]);
  const radius = useTransform(scrollYProgress, [0, 0.72], [44, 0]);
  // Offset the contained frame down by half the fixed header (h-16 = 64px) so its visible
  // top/bottom insets match instead of being crushed under the nav. Eases to 0 at full-bleed.
  const frameY = useTransform(scrollYProgress, [0, 0.72], [32, 0]);
  // Headline stays sharp the whole pin, then leaves by scrolling — never fades into murk.
  const scrimOpacity = useTransform(scrollYProgress, [0, 0.72], [0.6, 0.85]);

  return (
    <section ref={ref} className="relative h-[180vh]">
      <div className="sticky top-0 flex h-screen w-full items-center justify-center overflow-hidden">
        {/* Ambient firelight behind the frame while it's still contained. */}
        <div className="ember-radial pointer-events-none absolute inset-0" />

        {/* The expanding gate. */}
        <m.div
          style={reduce ? undefined : { scale, borderRadius: radius, y: frameY }}
          className="absolute h-[100svh] w-full origin-center overflow-hidden rounded-[44px] shadow-[0_40px_120px_-20px_rgba(0,0,0,0.8)]"
        >
          <VideoFrame
            fill
            rounded={false}
            priority
            src="/landing/hero.mp4"
            srcWebm="/landing/hero.webm"
            still="/landing/hero.jpg"
            label="Hero · The Keeper at the Gate"
            caption="Seedance 2.0 — caravanserai at dusk, a caravan emerges from the haze, the keeper opens the gate. Warm, cinematic, no UI."
          />
          <m.div
            style={reduce ? { opacity: 0.5 } : { opacity: scrimOpacity }}
            className="pointer-events-none absolute inset-0 bg-gradient-to-r from-night via-night/40 to-transparent"
          />
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-night/80 via-transparent to-night/30" />
        </m.div>

        {/* Headline — Harvey composition: stacked left in the negative space. Stays sharp
            through the pin. Choreographed cascade: each headline line rises from its own
            clip mask, then the supporting elements follow one beat apart — an orchestrated
            entrance instead of one block fading in. */}
        <div className="relative z-10 mx-auto w-full max-w-7xl px-6 lg:px-10">
          <div className="max-w-2xl">
            <MaskReveal
              as="h1"
              immediate
              delay={0.1}
              stagger={0.11}
              className="font-serif text-5xl leading-[1.02] tracking-tight text-parchment text-balance sm:text-6xl lg:text-7xl"
              lines={["The neutral", "control plane", "for every agent."]}
            />
            <Reveal immediate delay={0.45} y={14}>
              <p className="mt-6 max-w-lg text-lg leading-relaxed text-sand">
                Serai is the shared substrate where external agents plug in for
                memory, receipts, and approvals — with you at the gate.
              </p>
            </Reveal>
            <Reveal immediate delay={0.58} y={14}>
              <div className="flex flex-wrap items-center gap-4 pt-8">
              <Magnetic>
                <a
                  href="#install-cta"
                  className="group inline-flex items-center gap-2 rounded-full border border-parchment/25 bg-night/30 px-6 py-3 text-sm font-medium text-parchment backdrop-blur transition-all hover:border-parchment/50 hover:bg-night/50"
                >
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-ember shadow-[0_0_10px_rgba(214,133,47,0.7)]" />
                  Install
                  <span className="transition-transform duration-300 group-hover:translate-y-0.5">↓</span>
                </a>
              </Magnetic>
              <Magnetic>
                <Link
                  href={HUB_HOME_URL}
                  className="group inline-flex items-center gap-2.5 rounded-full border border-transparent bg-parchment px-6 py-3 text-sm font-medium text-night transition-all hover:border-parchment/30 hover:bg-night hover:text-parchment"
                >
                  <BrandLogo
                    variant="mark"
                    decorative
                    className="h-[1.15em] w-[1.15em] text-night group-hover:text-parchment"
                  />
                  Enter the Hub
                  <span className="transition-transform duration-300 group-hover:translate-x-1">→</span>
                </Link>
              </Magnetic>
              </div>
            </Reveal>
            <Reveal immediate delay={0.7} y={12}>
              <p className="mt-6 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[15px] text-parchment/85">
                <span>Use your</span>
                <AgentRotator />
                <span>subscription — Serai isn&rsquo;t the agent, it&rsquo;s the hub.</span>
              </p>
            </Reveal>
            <Reveal immediate delay={0.82} y={12}>
              <InstallCta id="install-cta" compact className="mt-7 max-w-lg" />
            </Reveal>
          </div>
        </div>
      </div>
    </section>
  );
}
