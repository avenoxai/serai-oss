import type { Metadata } from "next";
import { ArchitectureExplorer } from "@/components/architecture/architecture-explorer";
import { ARCHITECTURE_MAP } from "@/lib/architecture/map-data";
import { SITE_URL } from "@/lib/brand";

// serai.run/architecture — the public, bilingual map of how Serai fits together.
//
// Public ahead of launch: `PUBLIC_APEX_PATHS` in lib/access-control.ts exempts exactly this path
// on the marketing apex from the pre-launch gate (the hub host redirects here). Statically
// prerendered: the server renders the whole map in English, so the HTML carries every node label,
// purpose, layer and spine flow for crawlers and no-JS readers; the explorer then hydrates the
// interactivity and the Turkish switch on top. The map content is imported once here and handed
// to the client component as a prop, so it ships in the page payload rather than as a JS module.

const PATH = "/architecture";
const TITLE = "Serai architecture: how the agent hub fits together";
const DESCRIPTION =
  "An interactive map of Serai, the neutral hub your AI agents pass through: every piece, what it does, how the pieces connect, and the end-to-end paths a request takes.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: `${SITE_URL}${PATH}` },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: `${SITE_URL}${PATH}`,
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

export default function ArchitecturePage() {
  // No framer-motion here: every animation on this page is CSS (and switched off under
  // prefers-reduced-motion), which keeps the route's client JS to the explorer itself.
  return (
    <div className="relative grain min-h-screen overflow-x-clip bg-night font-sans text-parchment antialiased">
      <ArchitectureExplorer map={ARCHITECTURE_MAP} />
    </div>
  );
}
