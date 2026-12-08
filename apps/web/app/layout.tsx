import "./globals.css";
import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { BRAND_ASSETS, BRAND_DESCRIPTION, BRAND_NAME, SITE_URL } from "@/lib/brand";

const geistSans = Geist({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap"
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
  // Mono renders below-the-fold labels/chips and hub code spans — never the LCP text.
  // Skipping the high-priority font preload keeps it from competing with the landing
  // hero image + serif headline during the critical window; display:swap covers the gap.
  preload: false
});

export const metadata: Metadata = {
  // Absolute base for every relative metadata URL (notably the landing OG/Twitter image),
  // so prerendered social tags point at production instead of localhost.
  metadataBase: new URL(SITE_URL),
  title: `${BRAND_NAME} Agent Hub`,
  description: BRAND_DESCRIPTION,
  icons: {
    icon: [{ url: BRAND_ASSETS.favicon, type: "image/svg+xml" }],
    shortcut: [BRAND_ASSETS.favicon]
  }
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable}`}
    >
      <body className="relative isolate min-h-screen bg-background font-sans text-foreground antialiased">
        {children}
      </body>
    </html>
  );
}
