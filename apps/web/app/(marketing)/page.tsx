import type { Metadata } from "next";
import { preload } from "react-dom";
import { LandingNav } from "@/components/landing/landing-nav";
import { Hero } from "@/components/landing/hero";
import { SubstrateSection } from "@/components/landing/substrate-section";
import { ProductBeats } from "@/components/landing/product-beats";
import { AgentsStrip } from "@/components/landing/agents-strip";
import { MissionSection } from "@/components/landing/mission-section";
import { ClosingCta } from "@/components/landing/closing-cta";
import { LandingFooter } from "@/components/landing/landing-footer";
import { ScrollProgress } from "@/components/landing/scroll-progress";
import { FrameLines } from "@/components/landing/frame-lines";
import { MotionProvider } from "@/components/landing/motion-provider";
import { SkipToContent } from "@/components/ui-bits/skip-to-content";
import { SITE_URL } from "@/lib/brand";

const TITLE = "Serai — The Agent Hub";
const DESCRIPTION =
  "The neutral hub your AI agents pass through. Shared memory, receipts, and approvals — with you at the gate.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: SITE_URL,
    siteName: "Serai",
    type: "website",
    images: [{ url: "/landing/og.jpg", width: 1200, height: 675, alt: "Serai — the caravanserai gate at dusk" }]
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: ["/landing/og.jpg"]
  }
};

// Statically prerendered at build time — the page renders no request-scoped data
// (hub links are NEXT_PUBLIC_* values inlined at build), and the middleware adds
// a short deployment-tagged edge cache for the apex HTML only.

export default function LandingPage() {
  // Preload the hero poster — the unconditional LCP. The <video> paints this webp before the
  // multi-MB webm/mp4 can decode, so discovering it immediately (instead of after the video
  // element parses) is the single highest-leverage LCP win. We deliberately do NOT preload the
  // video: the browser uses only one of the two <source> codecs, so a guess wastes ~1MB.
  preload("/landing/hero.webp", { as: "image", type: "image/webp", fetchPriority: "high" });
  return (
    // LazyMotion boundary for the whole landing tree — every framer consumer on this surface renders
    // under here, so it's the single minimal wrap point that keeps the full `motion` engine out of the
    // marketing First Load JS. LazyMotion is a transparent context provider (renders no DOM element),
    // so the markup is byte-identical to before.
    <MotionProvider>
      <div className="relative grain min-h-screen overflow-x-clip bg-night font-sans text-parchment antialiased">
        <SkipToContent />
        <ScrollProgress />
        <FrameLines />
        <LandingNav />
        <main id="main-content" tabIndex={-1} className="outline-none">
          <Hero />
          {/* Proof strip directly under the hero — who plugs in, before why. */}
          <AgentsStrip />
          <SubstrateSection />
          <ProductBeats />
          <MissionSection />
          <ClosingCta />
        </main>
        <LandingFooter />
      </div>
    </MotionProvider>
  );
}
