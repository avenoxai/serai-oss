import type { Metadata } from "next";
import { BrandLockup } from "@/components/waitlist/brand-lockup";
import { WaitlistForm } from "@/components/waitlist/waitlist-form";
import { SITE_URL } from "@/lib/brand";

// Served by middleware on BOTH hosts while SERAI_ACCESS_MODE is closed: the apex renders it
// instead of the marketing landing, and the hub subdomain renders it for anyone whose session
// email is not on SERAI_ACCESS_ALLOWLIST. Physically top-level (not under `(marketing)` or
// `/app`) because both hosts rewrite here directly.

const TITLE = "Serai — Private beta";
const DESCRIPTION =
  "The neutral hub your AI agents pass through. Shared memory, receipts, and approvals — with you at the gate. Request access to the private beta.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: SITE_URL,
    siteName: "Serai",
    images: ["/landing/og.jpg"],
    type: "website"
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: ["/landing/og.jpg"]
  }
};

export default function ComingSoonPage() {
  return (
    <main className="relative isolate flex min-h-screen flex-col items-center justify-center overflow-hidden bg-night-deep px-6 py-20">
      {/* Codex-rendered engraved caravanserai courtyard, matching the login aside's treatment:
          AVIF (74KB) → WebP (126KB) → JPG (184KB), down from the 2.3MB source render. The art
          is composed with an empty centre so the headline sits on near-solid black; the scrims
          below only insure against extreme crops. bg-night-deep shows if every source 404s.
          Eager, not lazy — unlike the login aside this is the page's entire visual, so deferring
          it would flash an empty black screen on first paint. */}
      <picture className="pointer-events-none absolute inset-0" aria-hidden="true">
        <source srcSet="/coming-soon/gate.avif" type="image/avif" />
        <source srcSet="/coming-soon/gate.webp" type="image/webp" />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/coming-soon/gate.jpg"
          alt=""
          className="h-full w-full object-cover object-center"
          loading="eager"
          fetchPriority="high"
          decoding="async"
        />
      </picture>

      {/* Legibility scrims. Portrait viewports crop the framing architecture out to the sides,
          so the vertical wash keeps the copy readable at every aspect ratio, not just 16:9. */}
      <div
        className="pointer-events-none absolute inset-0 bg-gradient-to-b from-night-deep/70 via-night-deep/30 to-night-deep/80"
        aria-hidden="true"
      />

      {/* The same ember treatment the landing closes on, kept subtle now that the art carries
          the atmosphere — it just re-lights the centre where the image is intentionally empty. */}
      <div
        className="ember-radial pointer-events-none absolute inset-0 animate-ember-flicker opacity-40"
        aria-hidden="true"
      />

      <div className="relative z-10 w-full max-w-xl text-center">
        <BrandLockup className="mx-auto w-40 text-parchment" />

        <p className="mt-12 text-xs uppercase tracking-[0.2em] text-sand">Private beta</p>

        <h1 className="mt-5 font-serif text-5xl leading-[1.05] tracking-tight text-parchment sm:text-6xl">
          The gate isn&rsquo;t open yet.
        </h1>

        <p className="mx-auto mt-6 max-w-lg text-lg leading-relaxed text-sand">
          Serai is the neutral hub your AI agents pass through — shared memory, receipts,
          approvals, and tool routing, with you at the gate. We&rsquo;re letting people in a few at
          a time.
        </p>

        <WaitlistForm className="mx-auto mt-10 w-full max-w-lg text-left" />

        <p className="mt-10 text-xs leading-relaxed text-sand/70">
          One email when access opens. No newsletter, no sharing your address.
        </p>
      </div>
    </main>
  );
}
