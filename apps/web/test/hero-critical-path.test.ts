import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MaskReveal } from "../components/landing/mask-reveal";
import { Reveal } from "../components/landing/reveal";

// The hero critical path: above-the-fold copy must be legible at FIRST PAINT (before
// framer-motion's ~46KB downloads and hydrates), and the ~1.1MB hero video must NOT be
// fetched during the interactive window. These tests pin both invariants at the source
// level (the markup/CSS shape that guarantees the behavior) plus SSR-render the entrance
// components to prove the above-fold copy ships visible with no framer initial-hidden style.

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(resolve(appRoot, rel), "utf8");

const hero = read("components/landing/hero.tsx");
const maskReveal = read("components/landing/mask-reveal.tsx");
const reveal = read("components/landing/reveal.tsx");
const seamless = read("components/landing/seamless-video.tsx");
const globals = read("app/globals.css");

// The exact framer easing on the hero text path — MaskReveal + Reveal both use [0.22, 1, 0.36, 1].
// The CSS entrance must reproduce it as a cubic-bezier for pixel-identical motion.
const BEZIER = "cubic-bezier(0.22, 1, 0.36, 1)";

describe("FIX A — hero above-the-fold entrance runs as pure CSS (legible before hydration)", () => {
  describe("MaskReveal / Reveal expose an opt-in CSS `immediate` mode", () => {
    it("MaskReveal gained an `immediate` prop that renders the hero-rise-line keyframe", () => {
      expect(maskReveal).toContain("immediate");
      expect(maskReveal).toContain("hero-rise-line");
    });

    it("Reveal gained an `immediate` prop that renders the hero-rise-fade keyframe", () => {
      expect(reveal).toContain("immediate");
      expect(reveal).toContain("hero-rise-fade");
    });

    it("the below-the-fold framer path is untouched (still useInView / whileInView driven)", () => {
      // MaskReveal keeps its wrapper in-view observer + the travelling clip-mask initial state.
      expect(maskReveal).toContain("useInView");
      expect(maskReveal).toMatch(/initial=\{\{\s*y:\s*"115%"\s*\}\}/);
      // Reveal keeps its scroll-triggered whileInView entrance for everything below the fold.
      expect(reveal).toContain("whileInView");
      expect(reveal).toMatch(/initial=\{reduce\s*\?\s*false\s*:\s*\{\s*opacity:\s*0/);
    });
  });

  describe("the hero wires `immediate` onto every above-the-fold entrance", () => {
    it("the headline MaskReveal is immediate", () => {
      const tag = hero.slice(hero.indexOf("<MaskReveal"), hero.indexOf("/>", hero.indexOf("<MaskReveal")));
      expect(tag).toContain("immediate");
      expect(tag).toContain('as="h1"');
    });

    it("every <Reveal> in the hero is immediate (all four are above the fold)", () => {
      const opens = hero.match(/<Reveal\b/g) ?? [];
      const immediates = hero.match(/<Reveal\s+immediate\b/g) ?? [];
      expect(opens.length).toBe(4);
      expect(immediates.length).toBe(opens.length);
    });
  });

  describe("SSR: the above-fold copy renders visible, with the pose in CSS not inline framer style", () => {
    const headlineHtml = renderToStaticMarkup(
      createElement(MaskReveal, {
        as: "h1",
        immediate: true,
        delay: 0.1,
        stagger: 0.11,
        lines: ["The neutral", "control plane", "for every agent."]
      })
    );

    const sublineHtml = renderToStaticMarkup(
      createElement(Reveal, {
        immediate: true,
        delay: 0.45,
        y: 14,
        children: createElement("p", null, "Serai is the shared substrate")
      })
    );

    it("the headline text is present in server HTML (readable with JS disabled)", () => {
      expect(headlineHtml).toContain("The neutral");
      expect(headlineHtml).toContain("control plane");
      expect(headlineHtml).toContain("for every agent.");
      expect(headlineHtml.startsWith("<h1")).toBe(true);
    });

    it("headline lines carry the CSS animation class + inline delay/duration, not a framer transform", () => {
      expect(headlineHtml).toContain("hero-rise-line");
      // Per-line stagger: 0.1, 0.21, 0.32s; duration mirrors the framer 0.85s.
      expect(headlineHtml).toContain("animation-delay:0.1s");
      expect(headlineHtml).toContain("animation-duration:0.85s");
      // The hidden pose lives ONLY in the @keyframes from-state — never as an inline style that
      // would keep the copy invisible until framer hydrates.
      expect(headlineHtml).not.toContain("115%");
      expect(headlineHtml).not.toContain("translateY");
      // Clip mask preserved so the line still rises from behind an edge.
      expect(headlineHtml).toContain("overflow-hidden");
    });

    it("the subline renders visible with the fade class, no inline opacity:0 hidden state", () => {
      expect(sublineHtml).toContain("Serai is the shared substrate");
      expect(sublineHtml).toContain("hero-rise-fade");
      expect(sublineHtml).toContain("animation-delay:0.45s");
      // Travel distance passed via custom property so one keyframe serves y=12 and y=14.
      expect(sublineHtml).toContain("--hero-rise-y:14px");
      // A framer m.div with initial={{opacity:0,y}} would SSR exactly this hidden inline style;
      // its absence proves the immediate element is a plain element that cannot re-hide on mount.
      expect(sublineHtml).not.toContain("opacity:0");
      expect(sublineHtml).not.toContain("translateY(14px)");
    });
  });

  describe("globals.css carries the parity keyframes + reduced-motion kill-switch", () => {
    it("defines both hero-rise keyframes", () => {
      // The brace form anchors on the real definition, not the parity-map comment above it.
      expect(globals).toContain("@keyframes hero-rise-line {");
      expect(globals).toContain("@keyframes hero-rise-fade {");
    });

    it("hero-rise-line reproduces the framer MaskReveal config (translateY 115%->0, 0.85s, both)", () => {
      const kf = globals.slice(globals.indexOf("@keyframes hero-rise-line {"), globals.indexOf("@keyframes hero-rise-fade {"));
      expect(kf).toContain("translateY(115%)");
      const rule = globals.slice(globals.indexOf(".hero-rise-line {"));
      expect(rule).toContain("0.85s");
      expect(rule).toContain(BEZIER);
      expect(rule).toContain("both");
    });

    it("hero-rise-fade reproduces the framer Reveal config (opacity+translateY(var), 0.7s, both)", () => {
      const kf = globals.slice(globals.indexOf("@keyframes hero-rise-fade {"), globals.indexOf(".hero-rise-line {"));
      expect(kf).toContain("opacity: 0");
      expect(kf).toContain("var(--hero-rise-y");
      const rule = globals.slice(globals.indexOf(".hero-rise-fade {"));
      expect(rule).toContain("0.7s");
      expect(rule).toContain(BEZIER);
      expect(rule).toContain("both");
    });

    it("prefers-reduced-motion freezes both hero-rise animations (parity with the framer reduce path)", () => {
      const reduceIdx = globals.indexOf("@media (prefers-reduced-motion: reduce)");
      const block = globals.slice(reduceIdx, reduceIdx + 400);
      expect(block).toContain("hero-rise-line");
      expect(block).toContain("hero-rise-fade");
      expect(block).toMatch(/animation:\s*none\s*!important/);
    });
  });
});

describe("FIX B — hero video defers its ~1.1MB download out of the critical window", () => {
  it("both stacked <video> layers use preload=\"none\" (no eager fetch)", () => {
    const matches = seamless.match(/preload="none"/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2);
    // The old eager posture is gone.
    expect(seamless).not.toContain('preload="auto"');
    expect(seamless).not.toContain('preload="metadata"');
    expect(seamless).not.toContain("preload={preload}");
  });

  it("carries no auto-play attribute or native loop that would trigger an eager download", () => {
    expect(seamless).not.toContain("autoPlay");
    expect(seamless).not.toMatch(/autoplay/i);
    // `loop` is only meaningful with playback; JS drives the crossfade instead. No JSX `loop` attr.
    expect(seamless).not.toMatch(/^\s*loop\s*$/m);
  });

  it("starts playback from an effect deferred to idle, with a ~1.2s setTimeout backstop", () => {
    expect(seamless).toContain("requestIdleCallback");
    expect(seamless).toContain("setTimeout");
    expect(seamless).toContain("1200");
    // The deferred first play is what actually kicks the network request.
    expect(seamless).toMatch(/const start = \(\) => \{/);
    expect(seamless).toContain("a.play()");
  });

  it("tears the deferred start down on unmount (no leaked idle callback / timeout)", () => {
    expect(seamless).toContain("cancelIdleCallback");
    expect(seamless).toContain("clearTimeout");
  });

  it("reduced motion holds the poster as a static <img> and fetches no video at all", () => {
    expect(seamless).toContain("reduce && poster");
    const reduceReturn = seamless.slice(seamless.indexOf("reduce && poster"), seamless.indexOf("const sources"));
    expect(reduceReturn).toContain("<img");
    // No <video> in the reduced-motion branch — the only <video> tags live after it.
    expect(reduceReturn).not.toContain("<video");
  });

  it("keeps the crossfade + mobile invariants (two layers, second aria-hidden, muted + playsInline)", () => {
    // Count the two refs (unambiguous — a doc comment also spells "<video>s").
    expect((seamless.match(/ref=\{[ab]Ref\}/g) ?? []).length).toBe(2);
    expect(seamless).toContain("aria-hidden");
    expect((seamless.match(/playsInline/g) ?? []).length).toBe(2);
    expect((seamless.match(/muted/g) ?? []).length).toBe(2);
    // The dissolve is still opacity-tweened over the crossfade window.
    expect(seamless).toContain("transition-opacity");
    expect(seamless).toContain("CROSSFADE_SECONDS");
  });
});
