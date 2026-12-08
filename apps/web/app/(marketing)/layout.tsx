import { Fraunces } from "next/font/google";

// Display serif for the marketing surface — editorial, Silk Road heritage register.
const fraunces = Fraunces({
  subsets: ["latin"],
  variable: "--font-serif",
  display: "swap",
  // Only opsz — driven by `font-optical-sizing: auto` (globals.css) from the large serif headline
  // sizes incl. the LCP hero. The SOFT axis is unused (no font-variation-settings anywhere), so
  // dropping it trims the variable woff2 that blocks the styled headline paint, with no visual change.
  axes: ["opsz"]
});

export default function MarketingLayout({ children }: { children: React.ReactNode }) {
  return <div className={fraunces.variable}>{children}</div>;
}
